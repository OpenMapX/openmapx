import { createControlRootOperationKey } from "@openmapx/core/ops";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [] }));

const { assertMaintenanceIntentCapacity } = await import("../prospective-configuration");

type CapacityState = Parameters<typeof assertMaintenanceIntentCapacity>[0];

function maintenanceState(affectedServiceIds: string[], entries = 0): CapacityState {
  return {
    record: {
      maintenanceId: "33333333-3333-4333-8333-333333333333",
      prepareOperationKey: createControlRootOperationKey({
        notAfter: Date.now() + 600_000,
        nonce: Buffer.alloc(16, 3),
      }),
      affectedServiceIds,
    },
    preview: { entries },
  } as unknown as CapacityState;
}
const services = (count: number) => Array.from({ length: count }, (_, n) => `service-${n}`);

describe("configuration maintenance capacity", () => {
  it("counts the commit, data links and every service recreate", () => {
    const check = (ids: string[]) =>
      assertMaintenanceIntentCapacity(maintenanceState(ids), undefined);
    expect(() => check(services(31))).not.toThrow();
    expect(() => check(services(32))).toThrow("Prospective maintenance effect capacity exceeded");
    expect(() =>
      assertMaintenanceIntentCapacity(maintenanceState(services(30), 1), undefined),
    ).not.toThrow();
    expect(() =>
      assertMaintenanceIntentCapacity(maintenanceState(services(31), 1), undefined),
    ).toThrow("Prospective maintenance effect capacity exceeded");
  });
});
