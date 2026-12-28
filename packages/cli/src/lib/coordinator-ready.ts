/** Finite non-recreating coordinator Start inside existing writer/target ownership. */
import {
  assertArtifactTargetLeaseForward,
  assertControlExecutionForward,
} from "@openmapx/core/build-artifacts";
import {
  type DataManagerTransport,
  getStatus,
  unwrapDataManagerResponse,
} from "@openmapx/core/data-manager-sdk";
import type { CoordinatorMode } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { dockerComposeStream } from "./docker";
import { ensureComposeImages } from "./image-acquisition";

/** Data Manager, which applies the data links, did not answer or never became ready. */
export function coordinatorUnavailable(): Error {
  return new Error(
    "Data Manager is not ready, so the data links were not applied. Read its log with `openmapx services logs data-manager --tail 100`, fix the cause and run the command again.",
  );
}

export async function ensureCliCoordinatorReady(options: {
  ownership: services.VerifiedLifecycleOwnership;
  transport: DataManagerTransport;
  mode: CoordinatorMode;
}) {
  const authority = services.assertVerifiedLifecycleOwnership(options.ownership);
  if (!options.ownership.lease.serviceIds.includes("data-manager"))
    throw Error("Coordinator target ownership required");
  const forward = async () => {
    await assertControlExecutionForward(authority);
    await assertArtifactTargetLeaseForward(options.ownership.lease);
  };
  const ready = async () => {
    try {
      return unwrapDataManagerResponse(await getStatus({ transport: options.transport })).ok;
    } catch {
      return false;
    }
  };
  await forward();
  if (await ready()) return;
  if (options.mode !== "ensure-running") throw coordinatorUnavailable();
  await ensureComposeImages(["data-manager"], { withDependencies: true });
  await forward();
  const code = await dockerComposeStream(["up", "-d", "--no-recreate", "data-manager"]);
  if (code !== 0) throw Error("Configuration coordinator Start failed");
  const until = Math.min(Date.now() + 30000, authority.execution.deadlineAt);
  while (!(await ready())) {
    await forward();
    if (Date.now() >= until) throw coordinatorUnavailable();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await forward();
}
