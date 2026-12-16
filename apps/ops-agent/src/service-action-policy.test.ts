import { serviceActionDecisionSchema } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { describe, expect, it } from "vitest";
import type { OwnedServiceSnapshot } from "./owned-services";
import {
  decideRetiredServiceOperation,
  decideServiceAction,
  type ServiceAuthority,
} from "./service-action-policy";

const { CONTROL_PLANE_SERVICE_IDS } = services;

const authority: ServiceAuthority = {
  revisionId: "test",
  enabledServiceIds: new Set(["motis"]),
  services: [{ serviceId: "motis", isBuiltIn: true }],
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
    "never starts, replaces or pulls control-plane %s",
    (serviceId) => {
      const current = { ...snapshot, serviceId };
      const selected = {
        ...authority,
        services: [{ serviceId, isBuiltIn: true }],
        enabledServiceIds: new Set([serviceId]),
      };
      for (const action of ["start", "apply"] as const)
        expect(decideServiceAction(selected, current, action)).toMatchObject({
          available: false,
          reason: "control_plane",
        });
      // Fetching its image is a host step.
      expect(decideServiceAction(selected, current, "pull")).toEqual({
        available: false,
        execution: "host",
        reason: "host_only",
        workflow: null,
      });
      expect(decideServiceAction(selected, current, "logs").available).toBe(true);
    },
  );
  it("keeps every decision consistent with its portable schema", () => {
    for (const action of ["start", "logs", "pull", "apply"] as const)
      expect(
        serviceActionDecisionSchema.safeParse(decideServiceAction(authority, snapshot, action))
          .success,
      ).toBe(true);
  });
  it("retains logs after a stop and refuses unknown registry IDs", () => {
    expect(
      decideServiceAction(authority, { ...snapshot, state: "stopped" }, "logs").available,
    ).toBe(true);
    expect(decideServiceAction(authority, undefined, "logs").reason).toBe("not_owned");
    expect(
      decideServiceAction(authority, { ...snapshot, serviceId: "unknown" }, "logs").reason,
    ).toBe("not_owned");
    expect(
      decideServiceAction({ ...authority, enabledServiceIds: new Set() }, snapshot, "start").reason,
    ).toBe("disabled");
  });
});

describe("services this release cannot run", () => {
  it("lets a retired service be removed, and nothing else", () => {
    const authority = { retiredServiceIds: new Set(["old-svc"]) };
    expect(decideRetiredServiceOperation(authority, "old-svc", "service.remove")).toBe(true);
    expect(decideRetiredServiceOperation(authority, "old-svc", "service.pull")).toBe(false);
    expect(decideRetiredServiceOperation(authority, "old-svc", "service.start")).toBe(false);
    expect(decideRetiredServiceOperation(authority, "other", "service.remove")).toBe(false);
    expect(decideRetiredServiceOperation({}, "old-svc", "service.remove")).toBe(false);
  });
});
