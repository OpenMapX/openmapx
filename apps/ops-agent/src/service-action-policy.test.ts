import { SERVICE_ACTIONS, serviceActionDecisionSchema } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { describe, expect, it } from "vitest";
import type { OwnedServiceSnapshot } from "./owned-services";
import {
  decideRetiredServiceOperation,
  decideServiceAction,
  type ServiceAuthority,
} from "./service-action-policy";

const { CONTROL_PLANE_SERVICE_IDS, CORE_RESTART_SERVICE_IDS } = services;

const authority: ServiceAuthority = {
  revisionId: "test",
  enabledServiceIds: new Set(["motis"]),
  services: [{ serviceId: "motis", isBuiltIn: true, buildable: true }],
};
const snapshot: OwnedServiceSnapshot = {
  serviceId: "motis",
  containerId: "a".repeat(64),
  state: "running",
  configHash: null,
  provenance: {
    project: "openmapx",
    composeWorkingDirectory: "/trusted",
    composeConfigFiles: ["/trusted/docker-compose.generated.yml"],
    imageId: `sha256:${"b".repeat(64)}`,
  },
};
describe("shared service action decisions", () => {
  it.each(CONTROL_PLANE_SERVICE_IDS)(
    "manages control-plane %s only through its dedicated workflows",
    (serviceId) => {
      const current = { ...snapshot, serviceId };
      const selected = {
        ...authority,
        services: [{ serviceId, isBuiltIn: true, buildable: true }],
        enabledServiceIds: new Set([serviceId]),
      };
      for (const action of ["start", "stop", "apply", "build"] as const)
        expect(decideServiceAction(selected, current, action)).toMatchObject({
          available: false,
          reason: "control_plane",
        });
      // Updating it and fetching its image are host steps.
      for (const action of ["update", "pull"] as const)
        expect(decideServiceAction(selected, current, action)).toEqual({
          available: false,
          execution: "host",
          reason: "host_only",
          workflow: null,
        });
      expect(decideServiceAction(selected, current, "restart")).toMatchObject(
        (CORE_RESTART_SERVICE_IDS as readonly string[]).includes(serviceId)
          ? { available: true, workflow: "core-restart" }
          : { available: false, reason: "control_plane" },
      );
    },
  );
  it.each(CORE_RESTART_SERVICE_IDS)(
    "offers only the dedicated restart workflow for owned enabled %s",
    (serviceId) => {
      const current = { ...snapshot, serviceId };
      const selected = {
        ...authority,
        services: [{ serviceId, isBuiltIn: true, buildable: false }],
        enabledServiceIds: new Set([serviceId]),
      };
      expect(decideServiceAction(selected, current, "restart")).toEqual({
        available: true,
        execution: "workflow",
        reason: null,
        workflow: "core-restart",
      });
      expect(
        decideServiceAction({ ...selected, enabledServiceIds: new Set() }, current, "restart")
          .available,
      ).toBe(false);
      expect(decideServiceAction(selected, undefined, "restart").available).toBe(false);
      expect(
        decideServiceAction(selected, { ...current, state: "stopped" }, "restart").available,
      ).toBe(false);
      for (const action of ["start", "stop", "apply", "update"] as const)
        expect(decideServiceAction(selected, current, action).available).toBe(false);
    },
  );
  it("keeps every available direct decision consistent with its portable schema", () => {
    for (const action of SERVICE_ACTIONS)
      expect(
        serviceActionDecisionSchema.safeParse(decideServiceAction(authority, snapshot, action))
          .success,
      ).toBe(true);
    expect(decideServiceAction(authority, snapshot, "update")).toMatchObject({
      available: false,
      execution: "host",
      reason: "host_only",
    });
  });
  it("retains logs after stop, requires proven ownership for cleanup and refuses unknown registry IDs", () => {
    expect(
      decideServiceAction(authority, { ...snapshot, state: "stopped" }, "logs").available,
    ).toBe(true);
    expect(decideServiceAction(authority, { ...snapshot, state: "stopped" }, "stop").reason).toBe(
      "not_running",
    );
    expect(decideServiceAction(authority, undefined, "stop").reason).toBe("not_owned");
    expect(
      decideServiceAction(authority, { ...snapshot, serviceId: "unknown" }, "logs").reason,
    ).toBe("not_owned");
    expect(
      decideServiceAction(
        { ...authority, services: [{ serviceId: "motis", isBuiltIn: true, buildable: false }] },
        snapshot,
        "build",
      ).reason,
    ).toBe("not_buildable");
  });
});

describe("services this release cannot run", () => {
  it("lets a retired service be removed, and nothing else", () => {
    const authority = { retiredServiceIds: new Set(["old-svc"]) };
    expect(decideRetiredServiceOperation(authority, "old-svc", "service.remove")).toBe(true);
    expect(decideRetiredServiceOperation(authority, "old-svc", "service.stop")).toBe(false);
    expect(decideRetiredServiceOperation(authority, "old-svc", "service.start")).toBe(false);
    expect(decideRetiredServiceOperation(authority, "other", "service.remove")).toBe(false);
    expect(decideRetiredServiceOperation({}, "old-svc", "service.remove")).toBe(false);
  });
});
