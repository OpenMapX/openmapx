/** Actual queued API producer/reconciler. Only its owning test controls HTTP
 * reply delivery and kills this native process; no DB/service/authority mocks.
 * `update-request` hands the owning test's `system.update` payload to the
 * production producer, which takes only a check: a forged release payload
 * must be refused before the job runner writes or asks the agent anything. */

import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "../../../db";
import { handleServiceBulkJob } from "../../admin-job-handlers";
import { serviceApply } from "../../admin-ops";
import { jobRunner } from "../../job-runner";
import { initServiceRegistry } from "../../service-registry";

let body = "";
for await (const chunk of process.stdin) body += chunk;
const input = JSON.parse(body) as {
  action: "apply" | "update" | "update-request" | "reconcile";
  actorId?: string;
  updatePayload?: unknown;
  jobId?: string;
  serviceIds?: string[];
  noDeps?: boolean;
  filesystemFault?: "after-retirement-unlink";
};
if (input.filesystemFault !== undefined && input.filesystemFault !== "after-retirement-unlink")
  throw Error("Invalid fixture edge");
// The candidate lives in the agent's store: pause this API right after the
// typed operation that discards it.
if (input.filesystemFault !== undefined) {
  const rootDir = process.env.OPENMAPX_ROOT_DIR;
  if (!rootDir) throw Error("Fixture root directory unavailable");
  const fetchImpl = globalThis.fetch;
  const pause = (name: string, bytes: string | Buffer = "paused") => {
    const marker = join(rootDir, name);
    writeFileSync(`${marker}.partial`, bytes, { mode: 0o600, flag: "wx" });
    renameSync(`${marker}.partial`, marker);
    return new Promise<never>(() => {});
  };
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { operation?: { kind?: string; operationKey?: string } })
        : undefined;
    const kind = request?.operation?.kind;
    const candidate =
      kind === "configuration.candidate.discard"
        ? readFileSync(
            join(
              rootDir,
              "infra/docker/state/ops-agent/configuration-candidates",
              `${request?.operation?.operationKey}.json`,
            ),
          )
        : undefined;
    const response = await fetchImpl(url, init);
    if (response.ok && candidate) return pause("coordinator-retirement-unlinked", candidate);
    return response;
  }) as typeof fetch;
}
let exit = 2;
try {
  await initServiceRegistry({ strict: true });
  jobRunner.register("service.apply", async (ctx) => ({
    service: ctx.payload.service,
    action: "apply",
    ...(await serviceApply(ctx.payload.service as string, ctx)),
  }));
  jobRunner.register("service.batch.run", handleServiceBulkJob);
  let id: string;
  if (input.action === "reconcile") {
    if (typeof input.jobId !== "string" || !/^[a-f0-9-]{36}$/.test(input.jobId))
      throw Error("Invalid fixture job");
    id = input.jobId;
    await jobRunner.reconcile({ limit: 1 });
  } else {
    if (input.action === "update-request") {
      if (
        typeof input.actorId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(input.actorId) ||
        !input.updatePayload ||
        typeof input.updatePayload !== "object" ||
        Array.isArray(input.updatePayload)
      )
        throw Error("Invalid fixture update request");
      id = await jobRunner.enqueue(
        "system.update",
        input.updatePayload as Record<string, unknown>,
        input.actorId,
      );
    } else {
      if (input.action !== "apply" && input.action !== "update")
        throw Error("Invalid fixture action");
      id =
        input.action === "apply"
          ? await jobRunner.enqueueMaintenance(
              "service.apply",
              { service: "data-manager" },
              "native-coordinator-admin",
              randomUUID(),
            )
          : await jobRunner.enqueue("service.batch.run", {
              action: "update",
              serviceIds: input.serviceIds ?? ["data-manager"],
              ...(input.noDeps ? { noDeps: true } : {}),
            });
    }
    process.stdout.write(JSON.stringify({ event: "queued", jobId: id }) + "\n");
    const until = Date.now() + 240000;
    for (;;) {
      const [row] = await sql`SELECT status FROM admin_job WHERE id=${id}`;
      if (row && ["succeeded", "failed", "cancelled"].includes(row.status)) break;
      if (Date.now() >= until) throw Error("Fixture observation expired");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  const [row] = await sql`SELECT status FROM admin_job WHERE id=${id}`;
  process.stdout.write(
    JSON.stringify({ event: "result", status: row?.status ?? "missing" }) + "\n",
  );
  exit = row?.status === "succeeded" ? 0 : 2;
  await new Promise((resolve) => setTimeout(resolve, 0));
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      event: "result",
      state: "refused",
      errorClass: error instanceof Error ? error.name : "unknown",
    }) + "\n",
  );
} finally {
  await sql.end({ timeout: 2 });
}
process.exit(exit);
