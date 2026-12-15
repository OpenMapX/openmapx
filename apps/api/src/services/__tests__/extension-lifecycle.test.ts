/**
 * The disable job against mocked operations and database seams. The workflow
 * runs each step at once, so the order of effects is what the job does; the
 * step journal itself is the real workflow's, tested on its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const REPO = "0123456789abcdef";
const SNAPSHOT_BEFORE = new Map([["data-manager", '["before"]']]);

const RENDERED_REVISION = `cfg1_${"a".repeat(43)}`;

const state = vi.hoisted(() => ({
  enabled: new Map<string, boolean>(),
  acks: new Map<string, Set<string>>(),
  manifests: new Map<string, { services: Array<{ service: string; optional?: boolean }> }>(),
  extensions: new Map<
    string,
    {
      name: string;
      installationKind: "catalog" | "standalone";
      components: Array<{ kind: "service" | "integration"; componentId: string }>;
    }
  >(),
  order: [] as string[],
  appliedRoots: [] as string[][],
}));
const communityServices = vi.hoisted(() => ({
  services: [] as Array<{ manifest: { id: string } }>,
  incompatible: [] as Array<Record<string, unknown>>,
}));
const selection = vi.hoisted(() => ({
  source: "file",
  selectedRoots: [] as string[],
}));

// Off by default: each step runs at once. A test of a resumed job turns it on,
// and completed steps then answer from the journal as the real workflow does.
const journal = vi.hoisted(() => ({ on: false, steps: new Map<string, unknown>() }));
vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: vi.fn(async () => undefined) }));
vi.mock("../extension-workflow", () => {
  const run = async (name: string, effect: () => Promise<unknown>) => {
    if (journal.on && journal.steps.has(name)) return structuredClone(journal.steps.get(name));
    const result = await effect();
    if (journal.on) journal.steps.set(name, structuredClone(result ?? null));
    return result;
  };
  return {
    openExtensionWorkflow: vi.fn(async (ctx: JobContext) => ({ jobId: ctx.jobId })),
    extensionStep: vi.fn(
      async (_handle: unknown, name: string, _input: unknown, effect: () => Promise<unknown>) =>
        run(name, effect),
    ),
    extensionDatabaseStep: vi.fn(
      async (
        _handle: unknown,
        name: string,
        _input: unknown,
        write: (tx: unknown) => Promise<unknown>,
      ) => run(name, () => write({ transaction: true })),
    ),
    completedExtensionStep: vi.fn((_handle: unknown, name: string) =>
      journal.on && journal.steps.has(name) ? structuredClone(journal.steps.get(name)) : undefined,
    ),
  };
});
vi.mock("../attention", () => ({
  resolveAttention: vi.fn(async () => {
    state.order.push("resolveAttention");
  }),
}));
const requirements = vi.hoisted(
  () =>
    new Map<string, Array<{ kind: string; id: string; platform: string; webPlatform?: string }>>(),
);
const feedDocument = vi.hoisted(() => ({
  removed: [] as [string, string][],
  critical: [] as [string, { reason: string; maxVersion?: string }][],
  unverified: false,
}));
const catalogAdvisory = vi.hoisted(() => vi.fn());
vi.mock("../extension-store", () => ({
  getKillSwitch: async (options: { maxAgeMs: number }) => {
    const { document, unverified } = await readRevocations(options);
    const critical = new Map(document.critical);
    const additional = catalogAdvisory();
    if (additional) critical.set("maps", additional);
    return { critical, removed: new Map(document.removed), unverified };
  },
}));
vi.mock("../extension-revocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../extension-revocations")>()),
  readRevocations: vi.fn(async () => ({
    document: structuredClone({ removed: feedDocument.removed, critical: feedDocument.critical }),
    fetchedAtMs: 1,
    lastAttemptAtMs: null,
    stale: false,
    changed: false,
    unverified: feedDocument.unverified,
  })),
}));
const enforceRevocations = vi.hoisted(() => vi.fn());
vi.mock("../extension-revocation-check", () => ({ enforceRevocations }));
// Legacy acknowledgement readers and writers must stay unused.
const { acknowledgeAdvisory, acknowledgedAdvisoryKeys } = vi.hoisted(() => ({
  acknowledgeAdvisory: vi.fn(async (_tx: unknown, id: string, key: string) => {
    state.order.push("acknowledgeAdvisory");
    state.acks.set(id, new Set([...(state.acks.get(id) ?? []), key]));
  }),
  acknowledgedAdvisoryKeys: vi.fn(async (id: string) => new Set(state.acks.get(id) ?? [])),
}));
vi.mock("../extension-state", () => ({
  acknowledgedAdvisoryKeys,
  installedExtensionRecord: vi.fn(async (id: string) => {
    const extension = state.extensions.get(id);
    return extension
      ? {
          id,
          ...extension,
          installedVersion: "1.2.0",
          enabled: state.enabled.get(id) ?? true,
          manifest: structuredClone(state.manifests.get(id) ?? null),
        }
      : null;
  }),
  setExtensionEnabled: vi.fn(async (_tx: unknown, id: string, enabled: boolean) => {
    state.order.push("setExtensionEnabled");
    state.enabled.set(id, enabled);
  }),
  installedExtensionIds: vi.fn(async () => [...state.extensions.keys()].sort()),
  acknowledgeAdvisory,
}));
vi.mock("../extension-compatibility", () => ({
  extensionRequirements: vi.fn(async (id: string) => {
    state.order.push("extensionRequirements");
    return requirements.get(id) ?? [];
  }),
  releaseHeldBack: vi.fn(),
}));
vi.mock("../extension-data-removal", () => ({
  removeExtensionData: vi.fn(async () => {
    state.order.push("removeExtensionData");
    return { removed: ["volume:openmapx-maps-data"] };
  }),
}));
vi.mock("../extension-name-claims", () => ({
  claimedExtensionIds: vi.fn(async () => []),
}));
vi.mock("../extension-health-wait", () => ({
  waitForExtensionServicesHealthy: vi.fn(async () => {
    state.order.push("waitForExtensionServicesHealthy");
  }),
}));
vi.mock("../extension-installer", async () => {
  const { dockerComposeAction } = await import("../../utils/docker-compose");
  const { renderAndPersistCompose, serviceStart } = await import("../admin-ops");
  const { extensionStep } = await import("../extension-workflow");
  return {
    applySelectionRoots: vi.fn(async (_ctx: unknown, roots: string[]) => {
      state.order.push("applySelectionRoots");
      state.appliedRoots.push(roots);
    }),
    extensionEffects: vi.fn((workflow: { jobId: string }) => ({
      // Journalled per operation key, as the installer's effects are.
      dockerComposeAction: (
        service: string,
        action: Parameters<typeof dockerComposeAction>[1],
        options: Parameters<typeof dockerComposeAction>[2],
      ) =>
        extensionStep(workflow, `lifecycle:${options?.operationKey}`, null, () =>
          dockerComposeAction(service, action, options),
        ),
      renderAndPersistCompose: (options: Parameters<typeof renderAndPersistCompose>[0]) =>
        renderAndPersistCompose(options),
      serviceStart: (service: string, ctx: JobContext) => serviceStart(service, ctx),
    })),
    recoverBeforeExtensionChange: vi.fn(async () => {
      state.order.push("recover");
    }),
    restoreAppliedSelectionFromJob: vi.fn(),
  };
});
vi.mock("../../utils/docker-compose", () => ({
  dockerComposeAction: vi.fn(async () => {
    state.order.push("dockerComposeAction");
    return { exitCode: 0, stdout: "", stderr: "" };
  }),
}));
vi.mock("../admin-ops", () => ({
  renderAndPersistCompose: vi.fn(async () => {
    state.order.push("renderAndPersistCompose");
    return { revisionId: `cfg1_${"a".repeat(43)}` };
  }),
  serviceStart: vi.fn(async (service: string) => {
    state.order.push(`serviceStart:${service}`);
    return { changed: true };
  }),
}));
vi.mock("../community-repositories", () => ({
  readCommunityServices: vi.fn(async () => {
    state.order.push("readCommunityServices");
    return structuredClone(communityServices);
  }),
}));
const inspect = vi.hoisted(() => vi.fn());
vi.mock("../agent-read-cache", () => ({ readServicesInspect: inspect }));
vi.mock("../admin-cli", () => ({
  getServiceSelectionSummary: vi.fn(async () => structuredClone(selection)),
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: vi.fn(() => ({
    get: (id: string) => ({
      manifest: {
        container: id === "maps-tiles" ? { healthcheck: { test: ["CMD", "true"] } } : {},
      },
    }),
  })),
  initServiceRegistry: vi.fn(async () => undefined),
}));
vi.mock("../../integration-host", () => ({
  failedIntegrationLoads: vi.fn(() => []),
  heldBackIntegrationLoads: vi.fn(() => []),
  reloadIntegrations: vi.fn(async () => {
    state.order.push("reloadIntegrations");
    return { message: "ok", reloaded: 1, enabled: 1 };
  }),
}));
vi.mock("../extension-recovery", () => ({
  withExtensionChangeLock: vi.fn((work: () => Promise<unknown>) => work()),
}));
vi.mock("../capability-consumers", () => ({
  capabilityEndpointSnapshot: vi.fn(async () => {
    state.order.push("capabilityEndpointSnapshot");
    return SNAPSHOT_BEFORE;
  }),
  applyChangedCapabilityConsumers: vi.fn(async () => {
    state.order.push("applyChangedCapabilityConsumers");
  }),
}));

import {
  failedIntegrationLoads,
  heldBackIntegrationLoads,
  reloadIntegrations,
} from "../../integration-host";
import { writeAuditLog } from "../../utils/audit-log";
import { dockerComposeAction } from "../../utils/docker-compose";
import { getServiceSelectionSummary } from "../admin-cli";
import { JobObservationPending } from "../admin-job-failure";
import { renderAndPersistCompose, serviceStart } from "../admin-ops";
import { resolveAttention } from "../attention";
import { applyChangedCapabilityConsumers } from "../capability-consumers";
import { readCommunityServices } from "../community-repositories";
import { releaseHeldBack } from "../extension-compatibility";
import { removeExtensionData } from "../extension-data-removal";
import { waitForExtensionServicesHealthy } from "../extension-health-wait";
import { recoverBeforeExtensionChange } from "../extension-installer";
import {
  disableExtension,
  enableExtension,
  handleExtensionDisableJob,
  handleExtensionEnableJob,
  handleExtensionPurgeJob,
  purgeExtension,
  retainedExtensionIds,
} from "../extension-lifecycle";
import { claimedExtensionIds } from "../extension-name-claims";
import { withExtensionChangeLock } from "../extension-recovery";
import { advisoryKey, readRevocations } from "../extension-revocations";
import { setExtensionEnabled } from "../extension-state";
import { ApiOpsError } from "../ops-client";

const appliedRoots = {
  at: (index: number) => state.appliedRoots.at(index),
};
const storedManifest = (id: string) => {
  const manifest = state.manifests.get(id);
  if (!manifest) throw new Error(`no stored manifest for ${id}`);
  return manifest;
};

const ctx = {
  jobId: "00000000-0000-4000-8000-000000000001",
  jobType: "extension.disable",
  execution: { owner: "test-runner", version: 1 },
  checkpointResult: null,
  payload: {},
  signal: new AbortController().signal,
  log: vi.fn(async () => undefined),
  setProgress: vi.fn(async () => undefined),
  checkpoint: vi.fn(async () => undefined),
} as unknown as JobContext;

beforeEach(() => {
  state.enabled = new Map([
    ["maps", true],
    ["wx", true],
  ]);
  state.extensions = new Map([
    [
      "maps",
      {
        name: "Maps",
        installationKind: "catalog",
        components: [
          { kind: "service", componentId: "maps-tiles" },
          { kind: "service", componentId: "maps-geocoder" },
          { kind: "integration", componentId: "maps-overlay" },
        ],
      },
    ],
    [
      "wx",
      {
        name: "Weather",
        installationKind: "catalog",
        components: [{ kind: "integration", componentId: "wx-forecast" }],
      },
    ],
  ]);
  state.order = [];
  state.appliedRoots = [];
  state.acks = new Map();
  state.manifests = new Map([
    ["maps", { services: [{ service: "maps-tiles" }, { service: "maps-geocoder" }] }],
    ["wx", { services: [] }],
  ]);
  requirements.clear();
  communityServices.services = [
    { manifest: { id: "maps-tiles" } },
    { manifest: { id: "maps-geocoder" } },
  ];
  communityServices.incompatible = [];
  inspect.mockResolvedValue({ ok: false });
  selection.source = "file";
  selection.selectedRoots = ["api", "web", "maps-tiles", "maps-geocoder"];
  journal.on = false;
  journal.steps.clear();
  feedDocument.removed = [];
  feedDocument.critical = [];
  feedDocument.unverified = false;
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("disableExtension", () => {
  it("records the disabled state before it asks the agent for anything", async () => {
    vi.mocked(dockerComposeAction).mockRejectedValueOnce(new Error("agent unreachable"));
    await expect(
      disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" }),
    ).rejects.toThrow("agent unreachable");
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("keeps the disabled state when the agent cannot even be asked to recover or inspect", async () => {
    vi.mocked(recoverBeforeExtensionChange).mockRejectedValueOnce(new Error("agent unreachable"));
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" }),
    ).rejects.toThrow("agent unreachable");
    expect(state.enabled.get("maps")).toBe(false);
    expect(vi.mocked(setExtensionEnabled).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(recoverBeforeExtensionChange).mock.invocationCallOrder[0] ?? 0,
    );

    vi.mocked(readCommunityServices).mockRejectedValueOnce(new Error("agent unreachable"));
    state.enabled.set("maps", true);
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" }),
    ).rejects.toThrow("agent unreachable");
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("reloads integrations immediately after committing disabled, even when recovery, inspection, removal or render fails", async () => {
    vi.mocked(recoverBeforeExtensionChange).mockRejectedValueOnce(
      new Error('Job 7 has not finished undoing a change of extension "maps"'),
    );
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" }),
    ).rejects.toThrow("has not finished undoing");
    expect(state.enabled.get("maps")).toBe(false);
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
    expect(state.order).toEqual([
      "capabilityEndpointSnapshot",
      "setExtensionEnabled",
      "reloadIntegrations",
    ]);
    expect(vi.mocked(reloadIntegrations).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(recoverBeforeExtensionChange).mock.invocationCallOrder[0] ?? 0,
    );

    vi.clearAllMocks();
    state.order = [];
    state.enabled.set("maps", true);
    vi.mocked(readCommunityServices).mockRejectedValueOnce(new Error("agent unreachable"));
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" }),
    ).rejects.toThrow("agent unreachable");
    expect(state.enabled.get("maps")).toBe(false);
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    state.order = [];
    state.enabled.set("maps", true);
    vi.mocked(dockerComposeAction).mockRejectedValueOnce(new Error("container removal failed"));
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" }),
    ).rejects.toThrow("container removal failed");
    expect(state.enabled.get("maps")).toBe(false);
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    state.order = [];
    state.enabled.set("maps", true);
    vi.mocked(renderAndPersistCompose).mockRejectedValueOnce(new Error("render refused"));
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" }),
    ).rejects.toThrow("render refused");
    expect(state.enabled.get("maps")).toBe(false);
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
  });

  it("keeps removing services if the early integration reload throws, then fails if the final reload still throws", async () => {
    vi.mocked(reloadIntegrations).mockRejectedValueOnce(new Error("first reload failed"));
    await expect(
      disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" }),
    ).resolves.toMatchObject({ id: "maps" });
    expect(renderAndPersistCompose).toHaveBeenCalledTimes(1);
    expect(reloadIntegrations).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();
    state.enabled.set("maps", true);
    vi.mocked(reloadIntegrations).mockRejectedValue(new Error("still broken"));
    try {
      await expect(
        disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" }),
      ).rejects.toThrow("still broken");
      expect(renderAndPersistCompose).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(reloadIntegrations).mockReset();
    }
  });

  it("removes selected services without inspection, deselects them and renders once", async () => {
    await disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" });
    expect(vi.mocked(dockerComposeAction).mock.calls.map(([svc, action]) => [svc, action])).toEqual(
      [
        ["maps-tiles", "remove"],
        ["maps-geocoder", "remove"],
      ],
    );
    expect(state.appliedRoots.at(-1)).toEqual(["api", "web"]); // the roots before, minus the two services
    expect(renderAndPersistCompose).toHaveBeenCalledTimes(1);
    expect(reloadIntegrations).toHaveBeenCalledTimes(2);
    expect(state.order).toEqual([
      "capabilityEndpointSnapshot",
      "setExtensionEnabled",
      "reloadIntegrations",
      "recover",
      "readCommunityServices",
      "dockerComposeAction",
      "dockerComposeAction",
      "applySelectionRoots",
      "renderAndPersistCompose",
      "reloadIntegrations",
      "applyChangedCapabilityConsumers",
    ]);
  });

  it("removes containers without writing environment roots", async () => {
    selection.source = "env";
    await disableExtension(ctx, { id: "maps", actorId: null, reason: "admin" });
    expect(dockerComposeAction).toHaveBeenCalledTimes(2);
    expect(state.appliedRoots).toEqual([]);
    expect(renderAndPersistCompose).toHaveBeenCalledTimes(1);
  });

  it("removes a retired service without inspection and renders although the roots do not name it", async () => {
    communityServices.incompatible = [
      {
        repository: REPO,
        serviceId: "maps-tiles",
        extensionId: "maps",
        requiredPlatform: "9.0",
        reason: "platform",
        hasContainer: true,
      },
    ];
    communityServices.services = [];
    selection.selectedRoots = ["api", "web"];
    await disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" });
    expect(dockerComposeAction).toHaveBeenCalledWith("maps-tiles", "remove", expect.anything());
    expect(state.appliedRoots).toEqual([]);
    expect(renderAndPersistCompose).toHaveBeenCalledTimes(1);
  });

  it("disables two incompatible extensions independently", async () => {
    state.extensions.set("other", {
      name: "Other",
      installationKind: "catalog",
      components: [{ kind: "service", componentId: "other-svc" }],
    });
    state.enabled.set("other", true);
    communityServices.services = [];
    communityServices.incompatible = [
      { repository: REPO, serviceId: "maps-tiles", extensionId: "maps", hasContainer: true },
      {
        repository: "fedcba9876543210",
        serviceId: "other-svc",
        extensionId: "other",
        hasContainer: true,
      },
    ].map((entry) => ({ requiredPlatform: "9.0", reason: "platform", ...entry }));
    selection.selectedRoots = ["api", "web"];

    await disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" });
    expect(vi.mocked(dockerComposeAction).mock.calls.map(([svc]) => svc)).toEqual(["maps-tiles"]);
    expect(state.enabled.get("other")).toBe(true);

    await disableExtension(ctx, { id: "other", actorId: null, reason: "incompatible" });
    expect(vi.mocked(dockerComposeAction).mock.calls.map(([svc]) => svc)).toEqual([
      "maps-tiles",
      "other-svc",
    ]);
    expect(state.enabled.get("maps")).toBe(false);
    expect(state.enabled.get("other")).toBe(false);
  });

  it("requests idempotent removal even for absent deselected services", async () => {
    state.enabled.set("maps", false);
    selection.selectedRoots = ["api", "web"];
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "admin" }),
    ).resolves.toMatchObject({ id: "maps" });
    expect(vi.mocked(dockerComposeAction).mock.calls.map(([id, action]) => [id, action])).toEqual([
      ["maps-tiles", "remove"],
      ["maps-geocoder", "remove"],
    ]);
    expect(state.order).not.toContain("applySelectionRoots");
  });

  it("changes nothing more when it runs a second time", async () => {
    await disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" });
    selection.selectedRoots = ["api", "web"];
    vi.clearAllMocks();
    await expect(
      disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" }),
    ).resolves.toEqual({ id: "maps", services: 2, integrations: 1 });
    expect(vi.mocked(dockerComposeAction).mock.calls.map(([id, action]) => [id, action])).toEqual([
      ["maps-tiles", "remove"],
      ["maps-geocoder", "remove"],
    ]);
    expect(state.appliedRoots).toHaveLength(1);
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("is a no-op on services for an integration-only extension", async () => {
    await disableExtension(ctx, { id: "wx", actorId: "u1", reason: "admin" });
    expect(dockerComposeAction).not.toHaveBeenCalled();
    expect(renderAndPersistCompose).not.toHaveBeenCalled();
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
  });

  it("retries the integration reload at the end for an integration-only extension when the early reload throws, and fails if it still throws", async () => {
    vi.mocked(reloadIntegrations).mockRejectedValueOnce(new Error("first reload failed"));
    await expect(
      disableExtension(ctx, { id: "wx", actorId: "u1", reason: "admin" }),
    ).resolves.toEqual({ id: "wx", services: 0, integrations: 1 });
    expect(reloadIntegrations).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();
    state.enabled.set("wx", true);
    vi.mocked(reloadIntegrations)
      .mockRejectedValueOnce(new Error("still broken"))
      .mockRejectedValueOnce(new Error("still broken"));
    await expect(
      disableExtension(ctx, { id: "wx", actorId: "u1", reason: "admin" }),
    ).rejects.toThrow("still broken");
    expect(reloadIntegrations).toHaveBeenCalledTimes(2);
  });

  it("snapshots the capability endpoints first and applies changed consumers last", async () => {
    await disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" });
    expect(state.order[0]).toBe("capabilityEndpointSnapshot");
    expect(state.order.at(-1)).toBe("applyChangedCapabilityConsumers");
    expect(applyChangedCapabilityConsumers).toHaveBeenCalledWith(ctx, SNAPSHOT_BEFORE, "Maps");
  });

  it("takes the extension change lock and recovers past another extension's unfinished undo only", async () => {
    await disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" });
    expect(withExtensionChangeLock).toHaveBeenCalledTimes(1);
    expect(recoverBeforeExtensionChange).toHaveBeenCalledWith(ctx, {
      proceedPastOtherExtension: "maps",
    });
  });

  it("refuses an extension that is not installed, and a standalone integration", async () => {
    await expect(
      disableExtension(ctx, { id: "missing", actorId: "u1", reason: "admin" }),
    ).rejects.toThrow('Extension "missing" is not installed');
    state.extensions.set("local-1", {
      name: "Local",
      installationKind: "standalone",
      components: [{ kind: "integration", componentId: "local-one" }],
    });
    await expect(
      disableExtension(ctx, { id: "local-1", actorId: "u1", reason: "admin" }),
    ).rejects.toThrow();
    expect(state.order).not.toContain("setExtensionEnabled");
  });

  it("removes a verified sibling after a refusal and reports the first diagnostic", async () => {
    selection.selectedRoots = ["api", "web"];
    vi.mocked(dockerComposeAction).mockRejectedValueOnce(
      new ApiOpsError("runtime", {
        diagnostics: {
          tail: [{ stream: "stderr", message: "Verify maps-tiles on the host" }],
          truncated: false,
        },
      }),
    );
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "admin" }),
    ).rejects.toThrow("Verify maps-tiles on the host");
    expect(dockerComposeAction).toHaveBeenNthCalledWith(
      2,
      "maps-geocoder",
      "remove",
      expect.anything(),
    );
    expect(getServiceSelectionSummary).not.toHaveBeenCalled();
    expect(renderAndPersistCompose).not.toHaveBeenCalled();
  });

  it.each([new JobObservationPending("transport"), new ApiOpsError("recovery_required")])(
    "stops removal immediately for an unsettled operation (%s)",
    async (error) => {
      vi.mocked(dockerComposeAction).mockRejectedValueOnce(error);
      await expect(
        disableExtension(ctx, { id: "maps", actorId: null, reason: "admin" }),
      ).rejects.toBe(error);
      expect(dockerComposeAction).toHaveBeenCalledTimes(1);
    },
  );

  it("removes known containers before a failed selection read without writing roots", async () => {
    vi.mocked(getServiceSelectionSummary).mockRejectedValueOnce(new Error("selection unreadable"));
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "admin" }),
    ).rejects.toThrow("selection unreadable");
    expect(dockerComposeAction).toHaveBeenCalledTimes(2);
    expect(state.appliedRoots).toEqual([]);
    expect(renderAndPersistCompose).not.toHaveBeenCalled();
  });

  it("fails with the host instruction when the agent cannot verify a container it would remove", async () => {
    const instruction =
      'The container "openmapx-maps-tiles" of the retired service "maps-tiles" cannot be verified as one this installation created. Remove it on the host (docker rm -f openmapx-maps-tiles), then retry.';
    communityServices.services = [];
    communityServices.incompatible = [
      {
        repository: REPO,
        serviceId: "maps-tiles",
        extensionId: "maps",
        requiredPlatform: "9.0",
        reason: "platform",
        hasContainer: true,
      },
    ];
    vi.mocked(dockerComposeAction).mockRejectedValueOnce(
      new ApiOpsError("runtime", {
        diagnostics: { tail: [{ stream: "stderr", message: instruction }], truncated: false },
      }),
    );
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "incompatible" }),
    ).rejects.toThrow(instruction);
    expect(state.enabled.get("maps")).toBe(false);
    expect(renderAndPersistCompose).not.toHaveBeenCalled();
  });
});

describe("handleExtensionDisableJob", () => {
  it.each(["enabled", "removed"])("skips a queued retry after the owner was %s", async (change) => {
    if (change === "removed") state.extensions.delete("wx");
    await expect(
      handleExtensionDisableJob({
        ...ctx,
        payload: { id: "wx", actorId: null, reason: "admin", resumeOnly: true },
      } as JobContext),
    ).resolves.toMatchObject({ id: "wx", skipped: true });
    expect(withExtensionChangeLock).toHaveBeenCalled();
    expect(setExtensionEnabled).not.toHaveBeenCalled();
    expect(reloadIntegrations).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("disables the extension its payload names", async () => {
    await expect(
      handleExtensionDisableJob({
        ...ctx,
        payload: { id: "wx", actorId: null, reason: "incompatible" },
      } as JobContext),
    ).resolves.toEqual({ id: "wx", services: 0, integrations: 1 });
    expect(state.enabled.get("wx")).toBe(false);
  });

  it("records a disable the platform started in the audit log, with its reason", async () => {
    await handleExtensionDisableJob({
      ...ctx,
      payload: { id: "wx", actorId: null, reason: "incompatible" },
    } as JobContext);
    expect(writeAuditLog).toHaveBeenCalledWith({
      actorId: null,
      action: "extension.disable",
      targetId: "wx",
      details: { jobId: ctx.jobId, reason: "incompatible" },
    });
    vi.mocked(writeAuditLog).mockClear();
    state.enabled.set("wx", false);
    await handleExtensionDisableJob({
      ...ctx,
      payload: { id: "wx", actorId: null, reason: "admin", resumeOnly: true },
    } as JobContext);
    expect(writeAuditLog).toHaveBeenCalledWith({
      actorId: null,
      action: "extension.disable",
      targetId: "wx",
      details: { jobId: ctx.jobId, reason: "admin" },
    });
  });

  it("disables for the host without an actor, leaving the audit row to the host's admission", async () => {
    await expect(
      handleExtensionDisableJob({
        ...ctx,
        payload: { id: "wx", actorId: null, reason: "admin" },
      } as JobContext),
    ).resolves.toEqual({ id: "wx", services: 0, integrations: 1 });
    expect(state.enabled.get("wx")).toBe(false);
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("never lets a queued advisory disable stop an enabled extension", async () => {
    await expect(
      handleExtensionDisableJob({
        ...ctx,
        payload: { id: "wx", actorId: null, reason: "advisory", advisoryKey: "c".repeat(64) },
      } as JobContext),
    ).resolves.toMatchObject({ id: "wx", skipped: true });
    expect(state.enabled.get("wx")).toBe(true);
    expect(setExtensionEnabled).not.toHaveBeenCalled();
    expect(reloadIntegrations).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("lets a queued advisory disable finish only a teardown already under way", async () => {
    state.enabled.set("wx", false);
    await expect(
      handleExtensionDisableJob({
        ...ctx,
        payload: { id: "wx", actorId: null, reason: "advisory", advisoryKey: "c".repeat(64) },
      } as JobContext),
    ).resolves.toEqual({ id: "wx", services: 0, integrations: 1 });
    expect(reloadIntegrations).toHaveBeenCalled();
    expect(state.enabled.get("wx")).toBe(false);
  });

  it("leaves the audit row of an administrator's disable to the route that queued it", async () => {
    await handleExtensionDisableJob({
      ...ctx,
      payload: { id: "wx", actorId: "u1", reason: "admin" },
    } as JobContext);
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it("refuses a payload without an extension or with an unknown reason", async () => {
    await expect(
      handleExtensionDisableJob({ ...ctx, payload: { reason: "admin" } } as JobContext),
    ).rejects.toThrow();
    await expect(
      handleExtensionDisableJob({ ...ctx, payload: { id: "wx", reason: "whim" } } as JobContext),
    ).rejects.toThrow();
    expect(state.enabled.get("wx")).toBe(true);
  });
});

describe("enableExtension", () => {
  beforeEach(() => {
    state.enabled.set("maps", false);
    state.enabled.set("wx", false);
    selection.selectedRoots = ["api", "web"];
  });

  it("refuses to enable an extension this release cannot run", async () => {
    requirements.set("maps", [{ kind: "service", id: "maps-tiles", platform: "9.0" }]);
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      'Extension "maps": service maps-tiles needs platform 9.0; this release provides 1.0',
    );
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("rechecks a critical catalogue entry before writing the enabled state", async () => {
    catalogAdvisory.mockReturnValueOnce({ reason: "unsafe package" });
    await expect(enableExtension(ctx, { id: "maps", actorId: null })).rejects.toMatchObject({
      code: "EXTENSION_REVOKED",
    });
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("asks the feed afresh before it enables, falling back to the stored copy", async () => {
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    expect(readRevocations).toHaveBeenCalledWith({ maxAgeMs: 0 });
  });

  it("refuses to enable when neither the feed nor the stored copy can be read", async () => {
    feedDocument.unverified = true;
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toMatchObject({
      code: "EXTENSION_REVOCATION_UNVERIFIED",
      message:
        "The revocation list could not be checked: neither its stored copy nor the feed could be read. Try again in a few minutes.",
    });
    expect(state.enabled.get("maps")).toBe(false);
    expect(state.order).not.toContain("setExtensionEnabled");
  });

  it("refuses to enable an extension a current critical advisory covers, whatever was acknowledged", async () => {
    const advisory = { reason: "credential theft", maxVersion: "1.2.0" };
    const key = advisoryKey("critical", "maps", advisory);
    feedDocument.critical = [["maps", advisory]];
    state.acks.set("maps", new Set([key]));
    const legacy = { id: "maps", actorId: "u1", acknowledgedAdvisoryKey: key };
    await expect(
      enableExtension(ctx, legacy as Parameters<typeof enableExtension>[1]),
    ).rejects.toMatchObject({
      code: "EXTENSION_REVOKED",
      message:
        'Extension "maps" is under a security advisory (credential theft) that covers version 1.2.0 and earlier; update it to a later version to enable it',
    });
    feedDocument.critical = [["maps", { reason: "credential theft" }]];
    await expect(enableExtension(ctx, { id: "maps", actorId: null })).rejects.toThrow(
      'Extension "maps" is under a security advisory (credential theft) that covers every version; it cannot be enabled',
    );
    expect(state.enabled.get("maps")).toBe(false);
    expect(state.order).not.toContain("setExtensionEnabled");
    expect(acknowledgeAdvisory).not.toHaveBeenCalled();
    expect(acknowledgedAdvisoryKeys).not.toHaveBeenCalled();
  });

  it("checks the feed again when a job resumes after an earlier release journalled its check", async () => {
    journal.on = true;
    journal.steps.set("enable.compatibility", null);
    feedDocument.critical = [["maps", { reason: "credential theft" }]];
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toMatchObject({
      code: "EXTENSION_REVOKED",
    });
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("enables an installed version newer than the advisory covers, and one only withdrawn", async () => {
    feedDocument.critical = [["maps", { reason: "credential theft", maxVersion: "1.1.0" }]];
    feedDocument.removed = [["wx", "abandoned"]];
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    await enableExtension(ctx, { id: "wx", actorId: "u1" });
    expect(state.enabled.get("maps")).toBe(true);
    expect(state.enabled.get("wx")).toBe(true);
  });

  it("names the extension's own requirement and a component this release's rules refuse", async () => {
    requirements.set("maps", [
      { kind: "extension", id: "maps", platform: "1.0", webPlatform: "2.0" },
    ]);
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      'Extension "maps" needs webPlatform 2.0; this release provides 1.0',
    );
    requirements.set("maps", [{ kind: "service", id: "maps-tiles", platform: "" }]);
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      'Extension "maps": service maps-tiles is not accepted by this release',
    );
    expect(state.order).not.toContain("setExtensionEnabled");
    expect(dockerComposeAction).not.toHaveBeenCalled();
  });

  it("selects, pulls and starts every required service and reloads integrations", async () => {
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    expect(state.enabled.get("maps")).toBe(true);
    expect(appliedRoots.at(-1)).toEqual(["api", "web", "maps-tiles", "maps-geocoder"]);
    expect(
      vi
        .mocked(dockerComposeAction)
        .mock.calls.map(([svc, action, options]) => [
          svc,
          action,
          options?.expectedConfigurationRevisionId,
        ]),
    ).toEqual([
      ["maps-tiles", "pull", RENDERED_REVISION],
      ["maps-geocoder", "pull", RENDERED_REVISION],
    ]);
    expect(vi.mocked(serviceStart).mock.calls.map(([svc]) => svc)).toEqual([
      "maps-tiles",
      "maps-geocoder",
    ]);
    expect(waitForExtensionServicesHealthy).toHaveBeenCalledTimes(1);
  });

  it("pulls every enabled service before starting any even when a start advances the configuration revision", async () => {
    let currentRevision = RENDERED_REVISION;
    let startCount = 0;
    const calls: string[] = [];
    const originalCompose = vi.mocked(dockerComposeAction).getMockImplementation();
    const originalStart = vi.mocked(serviceStart).getMockImplementation();
    vi.mocked(dockerComposeAction).mockImplementation(async (svc, action, options) => {
      calls.push(`${action}:${svc}`);
      if (action === "pull" && options?.expectedConfigurationRevisionId !== currentRevision) {
        throw new ApiOpsError("conflict", {
          diagnostics: {
            tail: [{ stream: "stderr", message: "Pull configuration revision changed" }],
            truncated: false,
          },
        });
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    vi.mocked(serviceStart).mockImplementation(async (svc) => {
      calls.push(`start:${svc}`);
      startCount += 1;
      currentRevision = `cfg1_${String(startCount).repeat(43)}`;
    });

    try {
      await enableExtension(ctx, { id: "maps", actorId: "u1" });
    } finally {
      if (originalCompose) vi.mocked(dockerComposeAction).mockImplementation(originalCompose);
      if (originalStart) vi.mocked(serviceStart).mockImplementation(originalStart);
    }
    expect(calls).toEqual([
      "pull:maps-tiles",
      "pull:maps-geocoder",
      "start:maps-tiles",
      "start:maps-geocoder",
    ]);
  });

  it("leaves an optional service unselected", async () => {
    const service = storedManifest("maps").services[1];
    if (service) service.optional = true; // maps-geocoder
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    expect(appliedRoots.at(-1)).toEqual(["api", "web", "maps-tiles"]);
    expect(vi.mocked(serviceStart).mock.calls.map(([svc]) => svc)).toEqual(["maps-tiles"]);
  });

  it("goes back to disabled when a service cannot be pulled", async () => {
    vi.mocked(dockerComposeAction).mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "" });
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "Failed to pull",
    );
    expect(state.enabled.get("maps")).toBe(false);
    expect(appliedRoots.at(-1)).toEqual(["api", "web"]);
  });

  it("fails the enable with the public-image rule when the agent cannot pull anonymously", async () => {
    const refusal =
      "The image registry.example/private@sha256:0123 of maps could not be pulled without credentials. Community images must be publicly pullable.";
    vi.mocked(dockerComposeAction).mockRejectedValueOnce(
      new ApiOpsError("runtime", {
        diagnostics: { tail: [{ stream: "stderr", message: refusal }], truncated: false },
      }),
    );
    const failure = enableExtension(ctx, { id: "maps", actorId: "u1" });
    await expect(failure).rejects.toThrow(
      /could not be pulled without credentials\. Community images must be publicly pullable\./,
    );
    await expect(failure).rejects.toMatchObject({ message: refusal });
    expect(serviceStart).not.toHaveBeenCalled();
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("still reports the pull failure when the revert cannot render", async () => {
    vi.mocked(dockerComposeAction).mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "" });
    vi.mocked(renderAndPersistCompose)
      .mockResolvedValueOnce({ revisionId: RENDERED_REVISION } as never)
      .mockRejectedValueOnce(new Error("render failed"));
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "Failed to pull",
    );
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("stores no acknowledgement, not even one a queued job carries", async () => {
    const legacy = { id: "maps", actorId: "u1", acknowledgedAdvisoryKey: "a".repeat(64) };
    await enableExtension(ctx, legacy as Parameters<typeof enableExtension>[1]);
    expect(state.enabled.get("maps")).toBe(true);
    expect(acknowledgeAdvisory).not.toHaveBeenCalled();
    expect(state.acks.get("maps")).toBeUndefined();
  });

  it("removes the containers it started when the services do not become healthy", async () => {
    vi.mocked(waitForExtensionServicesHealthy).mockImplementationOnce(async () => {
      state.order.push("waitForExtensionServicesHealthy");
      throw new Error("maps-geocoder kept restarting");
    });
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "maps-geocoder kept restarting",
    );
    expect(
      vi
        .mocked(dockerComposeAction)
        .mock.calls.filter(([, action]) => action === "remove")
        .map(([svc, , options]) => [svc, options?.operationKey]),
    ).toEqual([
      ["maps-tiles", expect.stringMatching(/^opk1_/)],
      ["maps-geocoder", expect.stringMatching(/^opk1_/)],
    ]);
    expect(state.enabled.get("maps")).toBe(false);
    expect(state.order.slice(state.order.indexOf("waitForExtensionServicesHealthy"))).toEqual([
      "waitForExtensionServicesHealthy",
      "dockerComposeAction",
      "dockerComposeAction",
      "applySelectionRoots",
      "renderAndPersistCompose",
      "setExtensionEnabled",
      // Integrations loaded while the extension was enabled leave with it.
      "reloadIntegrations",
    ]);
  });

  it("does nothing and succeeds when the extension is already enabled", async () => {
    state.enabled.set("maps", true);
    selection.selectedRoots = ["api", "web", "maps-tiles", "maps-geocoder"];
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValue(new Error("not healthy yet"));
    try {
      await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).resolves.toEqual({
        id: "maps",
        services: 0,
        integrations: 0,
      });
    } finally {
      vi.mocked(waitForExtensionServicesHealthy).mockReset();
    }
    expect(state.enabled.get("maps")).toBe(true);
    expect(dockerComposeAction).not.toHaveBeenCalled();
    expect(state.order).not.toContain("setExtensionEnabled");
    expect(state.order).not.toContain("applySelectionRoots");
    expect(ctx.log).toHaveBeenCalledWith('Extension "maps" is already enabled.');
  });

  it("lets the second of two queued enables change nothing", async () => {
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    const calls = vi.mocked(dockerComposeAction).mock.calls.length;
    vi.mocked(waitForExtensionServicesHealthy).mockRejectedValue(new Error("not healthy"));
    try {
      await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).resolves.toMatchObject({
        services: 0,
      });
    } finally {
      vi.mocked(waitForExtensionServicesHealthy).mockReset();
    }
    expect(vi.mocked(dockerComposeAction).mock.calls).toHaveLength(calls);
    expect(state.enabled.get("maps")).toBe(true);
  });

  it("clears the notice that this release could not run the extension once it is enabled", async () => {
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    expect(resolveAttention).toHaveBeenCalledWith("extension-incompatible:maps");
    expect(releaseHeldBack).toHaveBeenCalledWith("maps");
    expect(state.order.indexOf("resolveAttention")).toBeGreaterThan(
      state.order.indexOf("setExtensionEnabled"),
    );
    vi.mocked(resolveAttention).mockRejectedValueOnce(new Error("database unavailable"));
    state.enabled.set("maps", false);
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).resolves.toMatchObject({
      id: "maps",
    });
  });

  it("finishes the undo instead of reporting success when a job resumes after its undo began", async () => {
    journal.on = true;
    vi.mocked(reloadIntegrations).mockRejectedValueOnce(new Error("reload failed"));
    // The process stops right after the disabled state was written back.
    vi.mocked(setExtensionEnabled)
      .mockImplementationOnce(async (_tx, id, enabled) => {
        state.enabled.set(id, enabled);
      })
      .mockImplementationOnce(async (_tx, id, enabled) => {
        state.enabled.set(id, enabled);
        throw new JobObservationPending("transport");
      });
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toBeInstanceOf(
      JobObservationPending,
    );
    expect(state.enabled.get("maps")).toBe(false);
    vi.mocked(dockerComposeAction).mockClear();
    vi.mocked(serviceStart).mockClear();
    state.order = [];

    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "reload failed",
    );
    expect(state.enabled.get("maps")).toBe(false);
    expect(serviceStart).not.toHaveBeenCalled();
    // The removals answer from the journal; nothing is pulled again.
    expect(dockerComposeAction).not.toHaveBeenCalled();
    expect(state.order).toContain("setExtensionEnabled");
    expect(state.order.at(-1)).toBe("reloadIntegrations");
  });

  it("undoes a resumed enable whose recovery check now refuses", async () => {
    journal.on = true;
    vi.mocked(serviceStart).mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toBeInstanceOf(
      JobObservationPending,
    );
    expect(state.enabled.get("maps")).toBe(true);

    vi.mocked(recoverBeforeExtensionChange).mockRejectedValueOnce(
      new Error('Job 7 has not finished undoing a change of extension "maps"'),
    );
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "has not finished undoing",
    );
    expect(state.enabled.get("maps")).toBe(false);
    expect(
      vi
        .mocked(dockerComposeAction)
        .mock.calls.filter(([, action]) => action === "remove")
        .map(([svc]) => svc),
    ).toEqual(["maps-tiles"]);
  });

  it("resumes rather than undoes an operation the agent has not settled", async () => {
    vi.mocked(serviceStart).mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toBeInstanceOf(
      JobObservationPending,
    );
    expect(state.enabled.get("maps")).toBe(true);
    expect(vi.mocked(dockerComposeAction).mock.calls.map(([, action]) => action)).toEqual([
      "pull",
      "pull",
    ]);
  });

  it("passes whether each service has a health check to the wait", async () => {
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    expect(waitForExtensionServicesHealthy).toHaveBeenCalledWith(
      [
        { id: "maps-tiles", hasHealthcheck: true },
        { id: "maps-geocoder", hasHealthcheck: false },
      ],
      expect.anything(),
    );
  });

  it.each(["setup", "import"] as const)(
    "undoes enable after a resolved reload with failure during %s",
    async (phase) => {
      vi.mocked(failedIntegrationLoads).mockReturnValueOnce([
        { id: "maps-overlay", phase, message: "unavailable" },
      ]);
      await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
        "maps-overlay",
      );
      expect(failedIntegrationLoads).toHaveBeenCalledWith(["maps-overlay"]);
      expect(state.enabled.get("maps")).toBe(false);
      expect(dockerComposeAction).toHaveBeenCalledWith("maps-tiles", "remove", expect.anything());
      expect(resolveAttention).not.toHaveBeenCalled();
    },
  );

  it("removes a deselected container left by a failed enable undo", async () => {
    vi.mocked(failedIntegrationLoads).mockReturnValueOnce([
      { id: "maps-overlay", phase: "setup", message: "unavailable" },
    ]);
    vi.mocked(dockerComposeAction)
      .mockImplementationOnce(async () => ({ exitCode: 0, stdout: "", stderr: "" }))
      .mockImplementationOnce(async () => ({ exitCode: 0, stdout: "", stderr: "" }))
      .mockRejectedValueOnce(new Error("remove failed"));
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "unavailable",
    );
    expect(state.enabled.get("maps")).toBe(false);
    expect(state.appliedRoots.at(-1)).toEqual(["api", "web"]);
    vi.clearAllMocks();
    await disableExtension(ctx, { id: "maps", actorId: null, reason: "admin" });
    expect(dockerComposeAction).toHaveBeenCalledWith("maps-tiles", "remove", expect.anything());
  });

  it("rejects disabled holds but honors safe mode on enable", async () => {
    vi.mocked(heldBackIntegrationLoads).mockReturnValueOnce([
      { id: "wx-forecast", loadState: "disabled", message: "still disabled" },
    ]);
    await expect(enableExtension(ctx, { id: "wx", actorId: "u1" })).rejects.toThrow(
      "still disabled",
    );
    expect(state.enabled.get("wx")).toBe(false);
    vi.mocked(heldBackIntegrationLoads).mockReturnValueOnce([
      { id: "wx-forecast", loadState: "safe-mode", message: "safe mode" },
    ]);
    await enableExtension(ctx, { id: "wx", actorId: "u1" });
    expect(state.enabled.get("wx")).toBe(true);
    expect(ctx.log).toHaveBeenCalledWith("safe mode");
  });

  it("goes back to disabled when the integrations cannot be reloaded", async () => {
    vi.mocked(reloadIntegrations).mockRejectedValueOnce(new Error("reload failed"));
    await expect(enableExtension(ctx, { id: "wx", actorId: "u1" })).rejects.toThrow(
      "reload failed",
    );
    expect(state.enabled.get("wx")).toBe(false);
    expect(dockerComposeAction).not.toHaveBeenCalled();
  });

  it("fails with the revert's own error when the disabled state cannot be written back", async () => {
    vi.mocked(dockerComposeAction).mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "" });
    vi.mocked(setExtensionEnabled)
      .mockImplementationOnce(async (_tx, id, enabled) => {
        state.enabled.set(id, enabled);
      })
      .mockRejectedValueOnce(new Error("database unavailable"));
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "database unavailable",
    );
  });

  it("follows the job's order: snapshot, recovery, compatibility, state, services, reload, consumers", async () => {
    await enableExtension(ctx, { id: "maps", actorId: "u1" });
    expect(state.order).toEqual([
      "capabilityEndpointSnapshot",
      "recover",
      "extensionRequirements",
      "setExtensionEnabled",
      "applySelectionRoots",
      "renderAndPersistCompose",
      "dockerComposeAction",
      "dockerComposeAction",
      "serviceStart:maps-tiles",
      "serviceStart:maps-geocoder",
      "waitForExtensionServicesHealthy",
      "reloadIntegrations",
      "applyChangedCapabilityConsumers",
      "resolveAttention",
    ]);
    expect(withExtensionChangeLock).toHaveBeenCalledTimes(1);
    expect(recoverBeforeExtensionChange).toHaveBeenCalledWith(ctx, {
      proceedPastOtherExtension: "maps",
    });
  });

  it("changes nothing while a change of the same extension waits for its recovery", async () => {
    vi.mocked(recoverBeforeExtensionChange).mockRejectedValueOnce(
      new Error('Job 7 has not finished undoing a change of extension "maps"'),
    );
    await expect(enableExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      "has not finished undoing",
    );
    expect(state.order).not.toContain("setExtensionEnabled");
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("refuses an extension that is not installed, and a standalone integration", async () => {
    await expect(enableExtension(ctx, { id: "missing", actorId: "u1" })).rejects.toThrow(
      'Extension "missing" is not installed',
    );
    state.extensions.set("local-1", {
      name: "Local",
      installationKind: "standalone",
      components: [{ kind: "integration", componentId: "local-one" }],
    });
    await expect(enableExtension(ctx, { id: "local-1", actorId: "u1" })).rejects.toThrow(
      "standalone",
    );
    expect(state.order).not.toContain("setExtensionEnabled");
  });
});

describe("handleExtensionEnableJob", () => {
  it("enables the extension its payload names", async () => {
    state.enabled.set("wx", false);
    await expect(
      handleExtensionEnableJob({ ...ctx, payload: { id: "wx", actorId: "u1" } } as JobContext),
    ).resolves.toEqual({ id: "wx", services: 0, integrations: 1 });
    expect(state.enabled.get("wx")).toBe(true);
  });

  it("brings the advisory notice up to date once the enabled state is stored", async () => {
    state.enabled.set("maps", false);
    enforceRevocations.mockImplementationOnce(async () => {
      state.order.push("enforceRevocations");
      expect(state.enabled.get("maps")).toBe(true);
    });
    await handleExtensionEnableJob({
      ...ctx,
      payload: { id: "maps", actorId: "u1" },
    } as JobContext);
    // The stored copy is enough: the job has just asked the feed.
    expect(enforceRevocations).toHaveBeenCalledWith({ only: "maps", exceptJobId: ctx.jobId });
    expect(state.order.indexOf("enforceRevocations")).toBeGreaterThan(
      state.order.lastIndexOf("setExtensionEnabled"),
    );
    expect(withExtensionChangeLock).toHaveBeenCalledTimes(1);
  });

  it("succeeds when the notice cannot be brought up to date, enforces after a terminal failure, and skips on resume-later", async () => {
    state.enabled.set("wx", false);
    enforceRevocations.mockRejectedValueOnce(new Error("database down"));
    await expect(
      handleExtensionEnableJob({ ...ctx, payload: { id: "wx", actorId: "u1" } } as JobContext),
    ).resolves.toMatchObject({ id: "wx" });
    expect(ctx.log).toHaveBeenCalledWith(
      "The advisory notice could not be brought up to date: database down",
      "stderr",
    );

    enforceRevocations.mockClear();
    state.enabled.set("maps", false);
    feedDocument.critical = [["maps", { reason: "credential theft" }]];
    await expect(
      handleExtensionEnableJob({ ...ctx, payload: { id: "maps", actorId: "u1" } } as JobContext),
    ).rejects.toThrow("is under a security advisory");
    expect(enforceRevocations).toHaveBeenCalledWith({ only: "maps", exceptJobId: ctx.jobId });

    enforceRevocations.mockClear();
    feedDocument.critical = [];
    state.enabled.set("maps", false);
    vi.mocked(serviceStart).mockRejectedValueOnce(new JobObservationPending("recovery_required"));
    await expect(
      handleExtensionEnableJob({ ...ctx, payload: { id: "maps", actorId: "u1" } } as JobContext),
    ).rejects.toBeInstanceOf(JobObservationPending);
    expect(enforceRevocations).not.toHaveBeenCalled();
  });

  it("fails with a bounded reason that carries no control characters", async () => {
    state.enabled.set("maps", false);
    const reason = `stolen\u0007 keys\u001b[31m\n${"x".repeat(5000)}`;
    feedDocument.critical = [["maps", { reason }]];
    const message = await enableExtension(ctx, { id: "maps", actorId: "u1" }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(message).toMatch(
      /^Extension "maps" is under a security advisory \(stolen keys \[31m xxx/,
    );
    expect(message.length).toBeLessThan(700);
    expect(message).toMatch(/that covers every version; it cannot be enabled$/);
  });

  it("refuses a payload without an extension", async () => {
    state.enabled.set("wx", false);
    await expect(
      handleExtensionEnableJob({ ...ctx, payload: { actorId: "u1" } } as JobContext),
    ).rejects.toThrow("extension enable job is missing id");
    expect(state.enabled.get("wx")).toBe(false);
  });

  it("enables for the host without an actor and ignores an acknowledgement a queued job carries", async () => {
    state.enabled.set("wx", false);
    await expect(
      handleExtensionEnableJob({ ...ctx, payload: { id: "wx", actorId: null } } as JobContext),
    ).resolves.toEqual({ id: "wx", services: 0, integrations: 1 });
    expect(state.enabled.get("wx")).toBe(true);
    state.enabled.set("wx", false);
    await expect(
      handleExtensionEnableJob({
        ...ctx,
        payload: { id: "wx", actorId: "u1", acknowledgedAdvisoryKey: "nope" },
      } as JobContext),
    ).resolves.toMatchObject({ id: "wx" });
    expect(acknowledgeAdvisory).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });
});

describe("purgeExtension", () => {
  it("purges only what is no longer installed", async () => {
    await expect(purgeExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      'Extension "maps" is installed; uninstall it with its data instead',
    );
    expect(removeExtensionData).not.toHaveBeenCalled();
    state.extensions.delete("maps");
    await expect(purgeExtension(ctx, { id: "maps", actorId: "u1" })).resolves.toEqual({
      id: "maps",
      removed: ["volume:openmapx-maps-data"],
    });
    expect(removeExtensionData).toHaveBeenCalledWith(ctx, "maps");
  });

  it("takes the lock, settles an unfinished change of the same extension first, and fails with the removal's own instruction", async () => {
    state.extensions.delete("maps");
    vi.mocked(removeExtensionData).mockImplementationOnce(async () => {
      state.order.push("removeExtensionData");
      throw new Error('Database role "ext_maps" is busy; try again in a new removal');
    });
    await expect(purgeExtension(ctx, { id: "maps", actorId: "u1" })).rejects.toThrow(
      'Database role "ext_maps" is busy',
    );
    expect(withExtensionChangeLock).toHaveBeenCalledTimes(1);
    expect(recoverBeforeExtensionChange).toHaveBeenCalledWith(ctx, {
      proceedPastOtherExtension: "maps",
    });
    expect(state.order.indexOf("recover")).toBeLessThan(state.order.indexOf("removeExtensionData"));
  });

  it("lists claimed extensions that are not installed", async () => {
    vi.mocked(claimedExtensionIds).mockResolvedValue(["maps", "gone"]);
    await expect(retainedExtensionIds()).resolves.toEqual(["gone"]);
  });

  it("refuses a purge job without an extension", async () => {
    state.extensions.delete("maps");
    await expect(handleExtensionPurgeJob({ ...ctx, payload: {} } as JobContext)).rejects.toThrow(
      "extension purge job is missing id",
    );
    await expect(
      handleExtensionPurgeJob({ ...ctx, payload: { id: "maps", actorId: "u1" } } as JobContext),
    ).resolves.toEqual({ id: "maps", removed: ["volume:openmapx-maps-data"] });
  });
});
