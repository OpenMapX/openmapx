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
const activeJobList = vi.hoisted(() => [] as Array<{ type: string; status: string }>);
const feedCritical = vi.hoisted(() => [] as [string, { reason: string; maxVersion?: string }][]);
const feedState = vi.hoisted(() => ({ unverified: false }));
const readCommunityServices = vi.hoisted(() => vi.fn());
const activeExtensionJobIds = vi.hoisted(() => vi.fn());
const raiseAttention = vi.hoisted(() => vi.fn());
const resolveAttention = vi.hoisted(() => vi.fn());
const enqueue = vi.hoisted(() => vi.fn());
const findActive = vi.hoisted(() => vi.fn());
const readReleaseStatus = vi.hoisted(() => vi.fn());
vi.mock("../release-status", () => ({ readReleaseStatus }));
vi.mock("../extension-state", () => ({
  installedExtensionManifests: async () => manifests,
  installedExtensionRecord: async (id: string) => {
    const record = records.get(id);
    return record
      ? { id, name: id, installationKind: "catalog", enabled: false, ...structuredClone(record) }
      : null;
  },
  activeExtensionJobIds,
  serializeExtensionChecks: <T>(run: () => Promise<T>) => run(),
}));
vi.mock("../community-service-inventory", () => ({ readCommunityServices }));
vi.mock("../../integration-host", () => ({
  getIntegration: (id: string) => {
    const manifest = loadedIntegrations.get(id);
    return manifest ? { manifest, loadState: "loaded" } : undefined;
  },
}));
vi.mock("../attention", () => ({ raiseAttention, resolveAttention }));
vi.mock("../job-runner", () => ({ jobRunner: { enqueue, findActive } }));
const inspect = vi.hoisted(() => vi.fn());
vi.mock("../agent-read-cache", () => ({ readServicesInspect: inspect }));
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
const { advisoryKey } = await import("../extension-revocations");
const {
  extensionManifestIncompatibilities,
  extensionRequirements,
  findIncompatibleExtensions,
  installedExtensionRequirements,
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
  inspect.mockResolvedValue({ ok: true, result: { services: [] } });
  selection.source = "file";
  selection.roots = [];
  selection.dependencies = [];
  activeJobList.splice(0, activeJobList.length);
  feedCritical.splice(0, feedCritical.length);
  feedState.unverified = false;
  for (const mock of [
    readCommunityServices,
    activeExtensionJobIds,
    raiseAttention,
    resolveAttention,
    enqueue,
    findActive,
    readReleaseStatus,
  ])
    mock.mockReset();
  readReleaseStatus.mockResolvedValue({ update: null, progress: null, open: false });
  readCommunityServices.mockImplementation(async () => structuredClone(community));
  activeExtensionJobIds.mockResolvedValue(new Set<string>());
  raiseAttention.mockResolvedValue("inserted");
  resolveAttention.mockResolvedValue(undefined);
  enqueue.mockResolvedValue("job-1");
  findActive.mockImplementation(async (type: string) => {
    const job = activeJobList.find((entry) => entry.type === type);
    return job ? { id: "job-0", status: job.status } : null;
  });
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

function activeJobs(jobs: Array<{ type: string; status: string }>): void {
  activeJobList.push(...jobs);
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
  afterEach(() => {
    stopExtensionReconciliation();
    vi.useRealTimers();
  });

  it("disables an enabled incompatible extension and says why", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [
      { kind: "integration", id: "overlay", platform: "1.0", webPlatform: "9.0" },
    ]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: ["maps"],
      resumed: [],
      retry: false,
    });
    expect(raiseAttention).toHaveBeenCalledWith({
      key: "extension-incompatible:maps",
      code: "extension-incompatible",
      params: { name: "Maps" },
      severity: "warning",
      source: "extensions",
      title: "Maps is disabled: this OpenMapX version cannot run it",
      detail:
        "integration overlay needs webPlatform 9.0; this release provides 1.0. Update the extension or uninstall it.",
      action: { label: "Open extensions", href: "/admin/extensions" },
    });
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, reason: "incompatible" },
      null,
    );
  });

  it("disables two incompatible extensions in one run", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: true },
      { id: "wx", name: "Weather", enabled: true },
    ]);
    requirements("maps", [{ kind: "integration", id: "overlay", platform: "9.0" }]);
    requirements("wx", [{ kind: "service", id: "wx-radar", platform: "9.0" }]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: ["maps", "wx"],
      resumed: [],
      retry: false,
    });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, reason: "incompatible" },
      null,
    );
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "wx", actorId: null, reason: "incompatible" },
      null,
    );
    expect(raiseAttention.mock.calls.map(([input]) => input.key)).toEqual([
      "extension-incompatible:maps",
      "extension-incompatible:wx",
    ]);
  });

  it("raises one item for an extension however many of its components are incompatible", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true, services: ["maps-retired"] }]);
    requirements("maps", [
      { kind: "extension", id: "maps", platform: "9.0" },
      { kind: "integration", id: "overlay", platform: "9.0" },
    ]);
    incompatibleServices([{ serviceId: "maps-retired", extensionId: "maps", hasContainer: true }]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: ["maps"],
      resumed: [],
      retry: false,
    });
    expect(raiseAttention).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("words the extension's own requirement without a component", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    await reconcileExtensionState();
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        detail:
          "The extension needs platform 9.0; this release provides 1.0. Update the extension or uninstall it.",
      }),
    );
  });

  it("says a component this release's rules refuse is not accepted", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    incompatibleServices([
      { serviceId: "maps-tiles", extensionId: "maps", hasContainer: false, reason: "rules" },
    ]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: [],
      retry: false,
    });
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        detail:
          "service maps-tiles is not accepted by this release. Update the extension or uninstall it.",
      }),
    );
    // Already disabled, with nothing selected and no container left: there is
    // nothing for a job to do, so none is queued on every run.
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("waits while a system update is active", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    activeJobs([{ type: "system.update", status: "running" }]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: [],
      retry: true,
    });
    expect(findActive).toHaveBeenCalledWith("system.update");
    expect(readCommunityServices).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention).not.toHaveBeenCalled();
  });

  it.each(["queued", "running"])(
    "waits while a return to the previous release is %s",
    async (status) => {
      installed([{ id: "maps", name: "Maps", enabled: true }]);
      requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
      activeJobs([{ type: "system.revert", status }]);
      await expect(reconcileExtensionState()).resolves.toMatchObject({ retry: true });
      expect(findActive).toHaveBeenCalledWith("system.revert");
      expect(readCommunityServices).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it("waits while release.status reports an open update", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    readReleaseStatus.mockResolvedValue({
      update: { updateId: "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f" },
      progress: null,
      open: true,
    });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ retry: true });
    expect(readCommunityServices).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("waits while the agent does not report whether an update is open", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    readReleaseStatus.mockResolvedValue({ unavailable: true });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ retry: true });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("does not disable while an install of the same extension is active", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: true },
      { id: "wx", name: "Weather", enabled: true },
    ]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    requirements("wx", [{ kind: "extension", id: "wx", platform: "9.0" }]);
    activeExtensionJobIds.mockResolvedValue(new Set(["maps"]));
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: ["wx"],
      resumed: [],
      retry: false,
    });
    expect(enqueue).not.toHaveBeenCalledWith(
      "extension.disable",
      expect.objectContaining({ id: "maps" }),
      null,
    );
    expect(raiseAttention.mock.calls.map(([input]) => input.key)).toEqual([
      "extension-incompatible:wx",
    ]);
    expect(resolveAttention).not.toHaveBeenCalledWith("extension-incompatible:maps");
  });

  it("raises its item but queues no second disable while the revocation check's disable is queued", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    activeExtensionJobIds.mockImplementation(async (options?: { types?: string[] }) =>
      options?.types?.includes("extension.disable") ? new Set(["maps"]) : new Set(),
    );
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: [],
      retry: false,
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(raiseAttention.mock.calls.map(([input]) => input.key)).toEqual([
      "extension-incompatible:maps",
    ]);
  });

  it("clears the item once the extension is compatible again", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false }]);
    requirements("maps", [{ kind: "service", id: "maps-tiles", platform: "1.0" }]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: [],
      retry: false,
    });
    expect(resolveAttention).toHaveBeenCalledWith("extension-incompatible:maps");
    expect(raiseAttention).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalledWith(
      "extension.enable",
      expect.anything(),
      expect.anything(),
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("finishes a disable that only got as far as the flag", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["api", "maps-tiles"]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: ["maps"],
      retry: false,
    });
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, resumeOnly: true, reason: "admin" },
      null,
    );
  });

  it("skips a retry when enable is admitted during assessment", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["maps-tiles"]);
    resolveAttention.mockImplementation(async (key: string) => {
      if (key === "extension-incompatible:maps")
        activeExtensionJobIds.mockResolvedValue(new Set(["maps"]));
    });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: [] });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("resumes a deselected service only while its owned container remains", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    inspect.mockResolvedValueOnce({
      ok: true,
      result: {
        services: [{ serviceId: "maps-tiles", state: "running", containerId: "a".repeat(64) }],
      },
    });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: ["maps"] });
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: [] });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("names the blocking root but retries only when an indirect service has a container", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["api", "consumer"]);
    selection.dependencies = ["maps-tiles"];
    const running = {
      ok: true,
      result: { services: [{ serviceId: "maps-tiles", containerId: "a".repeat(64) }] },
    };
    inspect.mockResolvedValueOnce(running);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: ["maps"] });
    for (const activeType of ["extension.disable", "extension.enable"]) {
      activeExtensionJobIds.mockImplementation(async (options?: { types?: string[] }) =>
        options?.types?.includes(activeType) ? new Set(["maps"]) : new Set(),
      );
      inspect.mockResolvedValueOnce(running);
      await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: [] });
      expect(resolveAttention).not.toHaveBeenCalledWith("extension-selection-dependency");
    }
    activeExtensionJobIds.mockResolvedValue(new Set());
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: [] });
    expect(resolveAttention).not.toHaveBeenCalledWith("extension-selection-dependency");
    expect(raiseAttention).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "extension-selection-dependency",
        detail: expect.stringMatching(/consumer.*maps-tiles/),
      }),
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
    inspect.mockResolvedValueOnce(running);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: ["maps"] });
    selectionRoots(["api", "consumer", "maps-tiles"], "env");
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: [] });
    expect(resolveAttention).not.toHaveBeenCalledWith("extension-selection-dependency");
    selection.dependencies = [];
    await reconcileExtensionState();
    expect(resolveAttention).toHaveBeenCalledWith("extension-selection-dependency");
  });

  it("resumes a disabled extension whose previous integration generation is still live", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false }]);
    requirements("maps", [{ kind: "integration", id: "layer", platform: "1.0" }]);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: ["maps"] });
    activeExtensionJobIds.mockResolvedValue(new Set(["maps"]));
    await reconcileExtensionState();
    activeExtensionJobIds.mockResolvedValue(new Set());
    loadedIntegrations.clear();
    await reconcileExtensionState();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("resumes an advisory-covered disabled extension with reason advisory and its advisoryKey", async () => {
    const advisory = { reason: "credential theft", maxVersion: "1.2.0" };
    const key = advisoryKey("critical", "maps", advisory);
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    const rec = records.get("maps");
    if (rec) (rec as { installedVersion?: string }).installedVersion = "1.2.0";
    selectionRoots(["api", "maps-tiles"]);
    feedCritical.push(["maps", advisory]);
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: ["maps"],
      retry: false,
    });
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, resumeOnly: true, reason: "advisory", advisoryKey: key },
      null,
    );
  });

  it("falls back to reason admin when resuming a disabled extension with an unverified revocation snapshot", async () => {
    const advisory = { reason: "credential theft", maxVersion: "1.2.0" };
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    const rec = records.get("maps");
    if (rec) (rec as { installedVersion?: string }).installedVersion = "1.2.0";
    selectionRoots(["api", "maps-tiles"]);
    feedCritical.push(["maps", advisory]);
    feedState.unverified = true;
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: ["maps"],
      retry: false,
    });
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, resumeOnly: true, reason: "admin" },
      null,
    );
  });

  it("finishes a disable whose retired service still has a container", async () => {
    installed([{ id: "maps", name: "Maps", enabled: false, services: ["maps-tiles"] }]);
    selectionRoots(["api"]);
    incompatibleServices([{ serviceId: "maps-tiles", extensionId: "maps", hasContainer: true }]);
    await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: ["maps"] });
    expect(enqueue).toHaveBeenCalledWith(
      "extension.disable",
      { id: "maps", actorId: null, resumeOnly: true, reason: "incompatible" },
      null,
    );
  });

  it.each(["inventory", "selection"])(
    "resumes live integrations while %s is unavailable",
    async (failure) => {
      installed([{ id: "maps", name: "Maps", enabled: false }]);
      requirements("maps", [{ kind: "integration", id: "layer", platform: "1.0" }]);
      if (failure === "inventory")
        readCommunityServices.mockRejectedValueOnce(new Error("offline"));
      else
        vi.mocked((await import("../admin-cli")).getServiceSelectionSummary).mockRejectedValueOnce(
          new Error("offline"),
        );
      await expect(reconcileExtensionState()).resolves.toMatchObject({
        resumed: ["maps"],
        retry: true,
      });
      loadedIntegrations.clear();
      await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: [], retry: false });
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it("asks to be run again when the agent cannot be asked", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "service", id: "maps-tiles", platform: "9.0" }]);
    readCommunityServices.mockRejectedValue(new Error("unreachable"));
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: [],
      retry: true,
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("keeps going past one extension it cannot queue a job for, and asks to be run again", async () => {
    installed([
      { id: "maps", name: "Maps", enabled: true },
      { id: "wx", name: "Weather", enabled: true },
    ]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    requirements("wx", [{ kind: "extension", id: "wx", platform: "9.0" }]);
    enqueue.mockRejectedValueOnce(new Error("database gone"));
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: ["wx"],
      resumed: [],
      retry: true,
    });
  });

  it("answers a run that starts while another is under way with that run", async () => {
    installed([{ id: "maps", name: "Maps", enabled: true }]);
    requirements("maps", [{ kind: "extension", id: "maps", platform: "9.0" }]);
    const [first, second] = await Promise.all([
      reconcileExtensionState(),
      reconcileExtensionState(),
    ]);
    expect(second).toEqual(first);
    expect(enqueue).toHaveBeenCalledTimes(1);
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
          resumed: [],
          retry: true,
        });
        expect(raiseAttention).toHaveBeenCalledWith(
          expect.objectContaining({
            detail: expect.stringMatching(/Remove maps-tiles from OPENMAPX_ENABLED_SERVICES/),
          }),
        );
        raiseAttention.mockClear();
      }
      expect(enqueue).not.toHaveBeenCalled();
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
      await expect(reconcileExtensionState()).resolves.toMatchObject({ resumed: ["maps"] });
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it("checks the environment selection again while it names a retired service, without queuing disables that cannot finish", async () => {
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
      disabled: [],
      resumed: [],
      retry: true,
    });
    expect(enqueue).not.toHaveBeenCalled();

    selectionRoots(["api"], "env");
    raiseAttention.mockClear();
    await expect(reconcileExtensionState()).resolves.toEqual({
      disabled: [],
      resumed: [],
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
