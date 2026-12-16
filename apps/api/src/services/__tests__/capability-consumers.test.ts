import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const state = vi.hoisted(() => ({
  services: [] as Array<Record<string, unknown>>,
  rows: [] as Array<Record<string, unknown>>,
  updateOpen: false,
  wake: vi.fn(),
  enqueueFails: false,
  enqueued: [] as Array<{ ctx: JobContext; consumer: string }>,
  raised: [] as Array<Record<string, unknown>>,
  resolved: [] as string[],
}));

vi.mock("../release-status", () => ({
  readReleaseStatus: async () => ({ open: state.updateOpen, update: null }),
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({
    list: () => state.services,
    get: (id: string) =>
      state.services.find((service) => (service.manifest as { id: string }).id === id),
  }),
}));
vi.mock("../extension-settings", () => ({
  listExtensionSettingRows: async () => state.rows,
  managedCapabilityTokens: () => ({}),
}));
vi.mock("../job-runner", () => ({ jobRunner: { wake: state.wake } }));
vi.mock("../retained-maintenance-job", () => ({
  retainExtensionConsumerApply: async (ctx: JobContext, consumer: string) => {
    if (state.enqueueFails) throw new Error("database unavailable");
    state.enqueued.push({ ctx, consumer });
    return "job-2";
  },
}));
vi.mock("../attention", () => ({
  raiseAttention: vi.fn(async (input: Record<string, unknown>) => {
    state.raised.push(input);
    return "inserted";
  }),
  resolveAttention: vi.fn(async (key: string) => {
    state.resolved.push(key);
  }),
}));

let consumers: typeof import("../capability-consumers");
beforeAll(async () => {
  consumers = await import("../capability-consumers");
});

const ctx = { jobId: "job-1" } as unknown as JobContext;
const dataManager = {
  manifest: { id: "data-manager", container: { image: "x", tag: "1" } },
  isBuiltIn: true,
  enabled: true,
};
const feedProvider = {
  manifest: {
    id: "oc-feed",
    provides: ["road-conditions-feed"],
    container: { image: "y", tag: "1", expose: [8080] },
  },
  isBuiltIn: false,
  enabled: true,
  extension: { id: "oc", approvedGrants: ["reachable-by-platform"] },
};

afterEach(() => {
  state.services = [];
  state.rows = [];
  state.updateOpen = false;
  state.wake.mockClear();
  state.enqueueFails = false;
  state.enqueued = [];
  state.raised = [];
  state.resolved = [];
});

describe("applying platform consumers whose endpoints changed", () => {
  it("enqueues nothing when no consumer's endpoints changed", async () => {
    state.services = [dataManager];
    const before = await consumers.capabilityEndpointSnapshot();
    await consumers.applyChangedCapabilityConsumers(ctx, before, "OpenConditions");
    expect(state.enqueued).toEqual([]);
    expect(state.raised).toEqual([]);
  });

  it("enqueues one apply of the consumer for the extension job", async () => {
    state.services = [dataManager];
    const before = await consumers.capabilityEndpointSnapshot();
    state.services = [dataManager, feedProvider];
    await consumers.applyChangedCapabilityConsumers(ctx, before, "OpenConditions");
    expect(state.enqueued).toEqual([
      {
        ctx,
        consumer: "data-manager",
      },
    ]);
    expect(state.wake).toHaveBeenCalledOnce();
    expect(state.resolved).toEqual(["capability-consumer-apply:data-manager"]);
  });

  it("raises one attention item and resolves when the enqueue fails, and a later success clears it", async () => {
    state.services = [dataManager];
    const before = await consumers.capabilityEndpointSnapshot();
    state.services = [dataManager, feedProvider];
    state.enqueueFails = true;
    await expect(
      consumers.applyChangedCapabilityConsumers(ctx, before, "OpenConditions"),
    ).resolves.toBeUndefined();
    expect(state.raised).toEqual([
      {
        key: "capability-consumer-apply:data-manager",
        code: "capability-consumer-apply",
        params: { label: "OpenConditions" },
        severity: "warning",
        source: "extensions",
        title: "Data Manager has not picked up OpenConditions yet",
        detail:
          "Choose Generate configuration under System, Deployment, then run openmapx services start data-manager on the host.",
        action: { label: "Open Deployment", href: "/admin/system/deployment" },
      },
    ]);
    state.enqueueFails = false;
    await consumers.applyChangedCapabilityConsumers(ctx, before, "OpenConditions");
    expect(state.wake).toHaveBeenCalledOnce();
    expect(state.resolved).toEqual(["capability-consumer-apply:data-manager"]);
  });

  it("raises the item and enqueues nothing when an update may be open", async () => {
    state.services = [dataManager];
    const before = await consumers.capabilityEndpointSnapshot();
    state.services = [dataManager, feedProvider];
    state.updateOpen = true;
    await consumers.applyChangedCapabilityConsumers(ctx, before, "OpenConditions");
    expect(state.enqueued).toEqual([]);
    expect(state.raised).toHaveLength(1);
    expect(state.wake).not.toHaveBeenCalled();
  });

  it("leaves a consumer that is not enabled alone", async () => {
    state.services = [{ ...dataManager, enabled: false }];
    const before = await consumers.capabilityEndpointSnapshot();
    state.services = [{ ...dataManager, enabled: false }, feedProvider];
    await consumers.applyChangedCapabilityConsumers(ctx, before, "OpenConditions");
    expect(state.enqueued).toEqual([]);
    expect(state.raised).toEqual([]);
  });
});
