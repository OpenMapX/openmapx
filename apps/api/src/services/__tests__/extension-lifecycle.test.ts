/**
 * The disable job against mocked operations and database seams. The workflow
 * runs each step at once, so the order of effects is what the job does; the
 * step journal itself is the real workflow's, tested on its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const REPO = "0123456789abcdef";
const SNAPSHOT_BEFORE = new Map([["data-manager", '["before"]']]);

const state = vi.hoisted(() => ({
  enabled: new Map<string, boolean>(),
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
  selectedRoots: [] as string[],
  effectiveIds: [] as string[],
}));

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../extension-workflow", () => ({
  openExtensionWorkflow: vi.fn(async (ctx: JobContext) => ({ jobId: ctx.jobId })),
  extensionStep: vi.fn(
    async (_handle: unknown, _name: string, _input: unknown, effect: () => Promise<unknown>) =>
      effect(),
  ),
  extensionDatabaseStep: vi.fn(
    async (
      _handle: unknown,
      _name: string,
      _input: unknown,
      write: (tx: unknown) => Promise<unknown>,
    ) => write({ transaction: true }),
  ),
}));
vi.mock("../extension-state", () => ({
  installedExtensionRecord: vi.fn(async (id: string) => {
    const extension = state.extensions.get(id);
    return extension ? { id, ...extension, enabled: state.enabled.get(id) ?? true } : null;
  }),
  setExtensionEnabled: vi.fn(async (_tx: unknown, id: string, enabled: boolean) => {
    state.order.push("setExtensionEnabled");
    state.enabled.set(id, enabled);
  }),
}));
vi.mock("../extension-installer", async () => {
  const { dockerComposeAction } = await import("../../utils/docker-compose");
  const { renderAndPersistCompose } = await import("../admin-ops");
  return {
    applySelectionRoots: vi.fn(async (_ctx: unknown, roots: string[]) => {
      state.order.push("applySelectionRoots");
      state.appliedRoots.push(roots);
    }),
    extensionEffects: vi.fn(() => ({
      dockerComposeAction: (
        service: string,
        action: Parameters<typeof dockerComposeAction>[1],
        options: Parameters<typeof dockerComposeAction>[2],
      ) => dockerComposeAction(service, action, options),
      renderAndPersistCompose: (options: Parameters<typeof renderAndPersistCompose>[0]) =>
        renderAndPersistCompose(options),
    })),
    recoverBeforeExtensionChange: vi.fn(async () => {
      state.order.push("recover");
    }),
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
}));
vi.mock("../community-repositories", () => ({
  readCommunityServices: vi.fn(async () => {
    state.order.push("readCommunityServices");
    return structuredClone(communityServices);
  }),
}));
vi.mock("../admin-cli", () => ({
  getServiceSelectionSummary: vi.fn(async () => structuredClone(selection)),
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: vi.fn(() => ({})),
  initServiceRegistry: vi.fn(async () => undefined),
}));
vi.mock("../../integration-host", () => ({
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

import { reloadIntegrations } from "../../integration-host";
import { dockerComposeAction } from "../../utils/docker-compose";
import { renderAndPersistCompose } from "../admin-ops";
import { applyChangedCapabilityConsumers } from "../capability-consumers";
import { readCommunityServices } from "../community-repositories";
import { recoverBeforeExtensionChange } from "../extension-installer";
import { disableExtension, handleExtensionDisableJob } from "../extension-lifecycle";
import { withExtensionChangeLock } from "../extension-recovery";
import { setExtensionEnabled } from "../extension-state";
import { ApiOpsError } from "../ops-client";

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
  communityServices.services = [
    { manifest: { id: "maps-tiles" } },
    { manifest: { id: "maps-geocoder" } },
  ];
  communityServices.incompatible = [];
  selection.selectedRoots = ["api", "web", "maps-tiles", "maps-geocoder"];
  selection.effectiveIds = ["api", "web", "postgis", "maps-tiles", "maps-geocoder"];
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

  it("removes each selected service container, deselects them and renders once", async () => {
    await disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" });
    expect(vi.mocked(dockerComposeAction).mock.calls.map(([svc, action]) => [svc, action])).toEqual(
      [
        ["maps-tiles", "remove"],
        ["maps-geocoder", "remove"],
      ],
    );
    expect(state.appliedRoots.at(-1)).toEqual(["api", "web"]); // the roots before, minus the two services
    expect(renderAndPersistCompose).toHaveBeenCalledTimes(1);
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
    expect(state.order).toEqual([
      "capabilityEndpointSnapshot",
      "setExtensionEnabled",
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

  it("removes a service this release only knows as incompatible, and renders although the roots do not name it", async () => {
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
    selection.effectiveIds = ["api", "web"];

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

  it("disabling an extension whose services are already deselected removes nothing and succeeds", async () => {
    state.enabled.set("maps", false);
    selection.selectedRoots = ["api", "web"];
    selection.effectiveIds = ["api", "web"];
    await expect(
      disableExtension(ctx, { id: "maps", actorId: null, reason: "admin" }),
    ).resolves.toMatchObject({ id: "maps" });
    expect(dockerComposeAction).not.toHaveBeenCalled();
  });

  it("changes nothing more when it runs a second time", async () => {
    await disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" });
    selection.selectedRoots = ["api", "web"];
    selection.effectiveIds = ["api", "web", "postgis"];
    vi.clearAllMocks();
    await expect(
      disableExtension(ctx, { id: "maps", actorId: "u1", reason: "admin" }),
    ).resolves.toEqual({ id: "maps", services: 2, integrations: 1 });
    expect(dockerComposeAction).not.toHaveBeenCalled();
    expect(state.enabled.get("maps")).toBe(false);
  });

  it("is a no-op on services for an integration-only extension", async () => {
    await disableExtension(ctx, { id: "wx", actorId: "u1", reason: "admin" });
    expect(dockerComposeAction).not.toHaveBeenCalled();
    expect(renderAndPersistCompose).not.toHaveBeenCalled();
    expect(reloadIntegrations).toHaveBeenCalledTimes(1);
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
  it("disables the extension its payload names", async () => {
    await expect(
      handleExtensionDisableJob({
        ...ctx,
        payload: { id: "wx", actorId: null, reason: "incompatible" },
      } as JobContext),
    ).resolves.toEqual({ id: "wx", services: 0, integrations: 1 });
    expect(state.enabled.get("wx")).toBe(false);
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
