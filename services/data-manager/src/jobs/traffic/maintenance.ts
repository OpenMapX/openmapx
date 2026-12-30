import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { atomicWriteFile } from "../../utils/atomic-write.js";
import type { DataExecutionContext } from "../execution/runtime.js";
import { dataExecutionWorkerContext } from "../execution/worker-scope.js";
import { boundedJson } from "./graph-generation.js";

const REQUEST = ".traffic-request.json";
const RESULT = ".traffic-result.json";
const WAY_MAP_BACKUP = ".traffic-way-edges.previous";
const ADMISSION_MARGIN_MS = 30_000;
type Plan =
  | { plan: "refreshWaysToEdges" | "rebuild-extract" }
  | { plan: "apply-predicted-and-rebuild"; preparedGeneration: string };

export function graphDirectory(root = process.env.DATA_DIR ?? "/data") {
  return dirname(
    process.env.TRAFFIC_TAR_PATH?.trim() || join(root, "valhalla", "osm-pbf", "traffic.tar"),
  );
}
export async function optionalStat(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** Online way export writes in place. Its backup also survives a crash. */
export async function assertWayFileReady(directory: string) {
  if (
    (await optionalStat(join(directory, WAY_MAP_BACKUP))) ||
    (await optionalStat(join(directory, "traffic-generations.unverified.json")))
  ) {
    throw new Error("Cannot filter an unverified Valhalla way file");
  }
}

async function read(path: string) {
  return (await optionalStat(path)) ? boundedJson(path) : null;
}
async function readResult(directory: string) {
  const result = await boundedJson(join(directory, RESULT)).catch(() => null);
  return typeof result?.ok === "boolean" ? result : null;
}
export async function currentGeneration(directory: string) {
  let manifest: Record<string, unknown> | null;
  try {
    manifest = await read(join(directory, "traffic-generations.json"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const generation = manifest?.graphGeneration;
  return manifest?.schemaVersion === 1 &&
    typeof generation === "string" &&
    /^[a-f0-9]{64}$/.test(generation) &&
    manifest.extractGeneration === generation &&
    manifest.waysToEdgesGeneration === generation &&
    typeof manifest.completedAt === "string" &&
    Number.isFinite(Date.parse(manifest.completedAt))
    ? generation
    : null;
}
async function serving() {
  try {
    const url = process.env.TRAFFIC_VALHALLA_URL?.trim() || "http://openmapx-valhalla:8002";
    const response = await fetch(new URL("/status", url), {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}
function id(fingerprint: string, plan: string) {
  return createHash("sha256").update(fingerprint).update(plan).digest("hex");
}

// Give the watchdog time to publish admission or the result before reusing the slot.
function expired(request: Record<string, unknown>) {
  return (
    typeof request.deadlineAt !== "number" || Date.now() >= request.deadlineAt + ADMISSION_MARGIN_MS
  );
}

/** The Valhalla target lease serializes the single request slot. An interrupted
 * execution observes its original request and never submits it a second time. */
export async function trafficRequestState(
  context: Pick<DataExecutionContext, "execution" | "dataRoot">,
) {
  const directory = graphDirectory(context.dataRoot);
  const fence = join(directory, ".traffic-maintenance.json");
  const request = (await read(join(directory, REQUEST))) ?? (await read(fence));
  if (!request || request.operationId !== id(context.execution.fingerprint, String(request.plan)))
    return "absent";
  let result = await readResult(directory);
  if (await optionalStat(fence)) return "pending";
  // An online refresh has no fence. Its backup of the way map stays until the
  // watchdog has kept the new map or put the old one back, at its next start
  // at the latest.
  if (await optionalStat(join(directory, WAY_MAP_BACKUP))) return "pending";
  if (!result || result.operationId !== request.operationId) {
    if (!expired(request)) return "pending";
    // Replace the offer by durable rename, retaining its identity for settlement.
    // The watchdog publishes its fence before checking for withdrawal.
    if (!request.withdrawn)
      await atomicWriteFile(
        join(directory, REQUEST),
        JSON.stringify({ ...request, withdrawn: true }),
        { durability: "full" },
      );
    if ((await optionalStat(fence)) || (await optionalStat(join(directory, WAY_MAP_BACKUP))))
      return "pending";
    result = await readResult(directory);
    if (!result || result.operationId !== request.operationId) return "failed";
  }
  if (!result.ok) return "failed";
  if (
    !(await serving()) ||
    (await optionalStat(join(directory, "traffic-generations.unverified.json")))
  )
    return expired(request) ? "failed" : "pending";
  if (request.plan !== "refreshWaysToEdges" && !result.graphGeneration) return "failed";
  return result.graphGeneration === (await currentGeneration(directory)) ? "succeeded" : "failed";
}

export async function requestTrafficMaintenance(plan: Plan) {
  const context = dataExecutionWorkerContext();
  if (!context?.targetAuthority)
    throw Error("Traffic maintenance requires a leased data execution");
  const { input } = await context.record();
  if (input.kind !== "traffic-maintenance" && input.kind !== "traffic-predicted")
    throw Error("Expected traffic execution");
  const directory = graphDirectory(context.dataRoot);
  const operationId = id(context.execution.fingerprint, plan.plan);
  const previous = await read(join(directory, REQUEST));
  if (previous?.operationId === operationId) {
    if (
      plan.plan === "apply-predicted-and-rebuild" &&
      previous.preparedGeneration !== plan.preparedGeneration
    )
      throw Error("Traffic request already names a different prepared generation");
  } else {
    if (
      previous &&
      !expired(previous) &&
      (await readResult(directory))?.operationId !== previous.operationId
    )
      throw Error("Unfinished traffic request");
    if (
      (await optionalStat(join(directory, ".traffic-maintenance.json"))) ||
      (await optionalStat(join(directory, ".traffic-disable.json")))
    )
      throw Error("Valhalla is fenced");
    if (!(await optionalStat(join(directory, "traffic-engine.json")))) {
      if (plan.plan === "rebuild-extract") return { changed: false };
      throw Error("Valhalla is absent");
    }
    if (await optionalStat(join(directory, "traffic-generations.unverified.json")))
      throw Error("Valhalla graph is being verified");
    const expectedGeneration = await currentGeneration(directory);
    if (plan.plan === "apply-predicted-and-rebuild") {
      const result = await readResult(directory);
      if (
        !expectedGeneration ||
        result?.operationId !== id(context.execution.fingerprint, "refreshWaysToEdges") ||
        result.ok !== true ||
        result.graphGeneration !== expectedGeneration
      )
        throw Error("Prepared rows require a current way map");
    }
    // Leave room for admission visibility and a final health check before
    // the execution timer turns an ordinary timeout into cancellation.
    const deadlineAt = context.execution.deadlineAt - ADMISSION_MARGIN_MS - 10_000;
    if (Date.now() >= deadlineAt) throw Error("Traffic request deadline passed");
    await context.assertForward();
    await atomicWriteFile(
      join(directory, REQUEST),
      JSON.stringify({
        ...plan,
        operationId,
        expectedGeneration,
        deadlineAt,
        startedAt: new Date().toISOString(),
      }),
      { durability: "full" },
    );
  }
  for (;;) {
    const state = await trafficRequestState(context);
    if (state === "succeeded") return { changed: true };
    if (state !== "pending") throw Error("Valhalla traffic maintenance did not succeed");
    await delay(500, undefined, { signal: context.signal });
  }
}
