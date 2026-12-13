import { createControlRootOperationKey } from "@openmapx/core/ops";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({ db: {} }));
vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [] }));

const { assertMaintenanceIntentCapacity } = await import("../prospective-configuration");

type CapacityState = Parameters<typeof assertMaintenanceIntentCapacity>[0];

function platformState(affectedServiceIds: string[]): CapacityState {
  return {
    record: {
      maintenanceId: "33333333-3333-4333-8333-333333333333",
      prepareOperationKey: createControlRootOperationKey({
        notAfter: Date.now() + 600_000,
        nonce: Buffer.alloc(16, 3),
      }),
      affectedServiceIds,
      privatePlatformIntent: { affectedServiceIds },
    },
    preview: { entries: 0 },
  } as unknown as CapacityState;
}
const services = (count: number) => Array.from({ length: count }, (_, n) => `service-${n}`);

describe("platform maintenance capacity", () => {
  it("counts service recreates and a single protected-service handoff", () => {
    const check = (ids: string[]) => assertMaintenanceIntentCapacity(platformState(ids), undefined);
    expect(() => check(services(31))).not.toThrow();
    expect(() => check(services(32))).toThrow("Prospective maintenance effect capacity exceeded");
    expect(() => check([...services(30), "api", "web"])).not.toThrow();
    expect(() => check([...services(31), "api", "web"])).toThrow(
      "Prospective maintenance effect capacity exceeded",
    );
  });
});
