import { createControlRootOperationKey, type MaintenanceRecord } from "@openmapx/core/ops";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [] }));

const { assertMaintenanceIntentCapacity, recreatedServiceIds } = await import(
  "../prospective-configuration"
);

type CapacityState = Parameters<typeof assertMaintenanceIntentCapacity>[0];

/** A converge candidate's state: a platform intent that selects no services of its own. */
function convergeState(): CapacityState {
  return {
    record: {
      maintenanceId: "33333333-3333-4333-8333-333333333333",
      prepareOperationKey: createControlRootOperationKey({
        notAfter: Date.now() + 600_000,
        nonce: Buffer.alloc(16, 3),
      }),
      affectedServiceIds: [],
      privatePlatformIntent: { converge: true },
    },
    preview: { entries: 0 },
  } as unknown as CapacityState;
}
const services = (count: number) => Array.from({ length: count }, (_, n) => `service-${n}`);

describe("a converge's maintenance capacity", () => {
  it("counts the drifted services the converge job found as recreate steps", () => {
    const checkpoint = (converged: string[]) => ({ _systemConverge: { converged } });
    expect(() =>
      assertMaintenanceIntentCapacity(convergeState(), undefined, checkpoint(services(31))),
    ).not.toThrow();
    expect(() =>
      assertMaintenanceIntentCapacity(convergeState(), undefined, checkpoint(services(32))),
    ).toThrow("Prospective maintenance effect capacity exceeded");
    // Protected services share one handoff step.
    expect(() =>
      assertMaintenanceIntentCapacity(
        convergeState(),
        undefined,
        checkpoint([...services(30), "api", "web"]),
      ),
    ).not.toThrow();
  });

  it("refuses when the converge job's targets cannot be read", () => {
    expect(() => assertMaintenanceIntentCapacity(convergeState(), undefined, {})).toThrow(
      "Converge targets unavailable",
    );
  });
});

describe("what a maintenance recreated", () => {
  it("names the services of its committed recreate and handoff steps", () => {
    const step = (
      phase: string,
      operation: Record<string, unknown>,
      outcome: string | undefined = "committed",
    ) => ({ phase, operation, state: outcome ? "terminal" : "pending", outcome });
    const record = {
      steps: [
        step("configuration-commit", { kind: "stack.render" }),
        step("maintenance-hardlinks", { kind: "configuration.hardlinks.apply" }),
        step("maintenance-recreate", { kind: "service.recreate", serviceId: "martin" }),
        step("maintenance-recreate", { kind: "service.recreate", serviceId: "osrm" }, "contained"),
        step("maintenance-recreate", { kind: "service.recreateIsolated", serviceId: "valhalla" }),
        step("maintenance-handoff", {
          kind: "configurationHandoff.prepare",
          serviceIds: ["web", "api"],
        }),
      ],
    } as unknown as MaintenanceRecord;
    expect(recreatedServiceIds(record)).toEqual(["api", "martin", "valhalla", "web"]);
  });
});
