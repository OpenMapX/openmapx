import type { HostStatus } from "@openmapx/core/build-artifacts";
import type { OpsErrorClass } from "@openmapx/core/ops";
import { hostStatus } from "./admin-ops";
export type InspectRead =
  | { ok: true; result: NonNullable<HostStatus["services"]>; at: number }
  | {
      ok: false;
      failure: "unreachable" | "refused";
      errorClass: OpsErrorClass | "network" | "timeout" | "stale";
      at: number;
    };
export async function readServicesInspect(): Promise<InspectRead> {
  const snapshot = hostStatus();
  return snapshot?.services
    ? { ok: true, result: snapshot.services, at: snapshot.at }
    : {
        ok: false,
        at: Date.now(),
        failure: "unreachable",
        errorClass: snapshot ? "runtime" : "stale",
      };
}
