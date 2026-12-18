import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import type { DataExecutionInput } from "@openmapx/core/data-manager-contracts";
import { scheduledJobs } from "croner";
import { afterEach, expect, it, vi } from "vitest";
import { scheduleNotablePlaces } from "../notable-places/schedule.js";
import { createNotablePlacesRuntimeState } from "../notable-places/state.js";
import { ScheduledJobDeferred } from "./admission.js";
import { createDataExecutionRuntime } from "./runtime.js";
import type { DataExecutionStore } from "./store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function hostChange(target: string) {
  const root = mkdtempSync(join(tmpdir(), "omx-scheduled-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  control.provisionControlDirectories(root);
  const installation = control.openControlInstallation({
    infraDir: root,
    role: "data-manager",
    serviceIds: ["data-manager", "valhalla", "motis", "motis-staging", "motis-feed-proxy"],
  });
  cleanups.push(() => control.closeControlInstallation(installation));
  const owner = {
    executor: "host-cli" as const,
    principal: "host-cli" as const,
    executionId: randomUUID(),
    operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 60_000,
  };
  const host = control.localLeaseBackend(
    control.openLeaseStore({ directory: control.leaseStoreDirectory(root), purpose: "test" }),
  );
  const { leaseId } = await host.acquire({
    owner,
    ownerKind: "extension.remove",
    targets: [target],
  });
  const controlJournal = control.createDataExecutionControlJournal(installation, {
    unsafe: vi.fn(),
  });
  // Stop at the durable admission boundary. No worker or database is needed.
  const admit = vi
    .fn()
    .mockResolvedValue({ created: false, record: { status: { status: "queued" } } });
  const runtime = createDataExecutionRuntime({
    store: { controlJournal, admit } as unknown as DataExecutionStore,
    dispatch: vi.fn(),
  });
  return {
    admit,
    tick: (input: DataExecutionInput, trigger: "cron" | "cli" | "api" | "bootstrap" = "cron") =>
      runtime.admit(input, { trigger, operationKey: randomUUID() }),
    async release() {
      await host.settle({
        leaseId,
        key: null,
        settlement: {
          identity: owner,
          outcome: "committed",
          publication: "committed",
          terminalReceiptDigest: "c".repeat(64),
        },
      });
      await host.release({ leaseId });
    },
  };
}

it.each([
  ["valhalla", { kind: "traffic-maintenance", task: "extract-guard" }],
  ["valhalla", { kind: "traffic-predicted" }],
  ["data-manager", { kind: "overture-sync", region: "europe/germany/berlin" }],
  ["motis-staging", { kind: "transit-sync", countries: ["de"] }],
] satisfies [string, DataExecutionInput][])(
  "skips admission while the host holds %s for %j and admits the next tick",
  async (target, input) => {
    const h = await hostChange(target);
    await expect(h.tick(input)).rejects.toBeInstanceOf(ScheduledJobDeferred);
    expect(h.admit).not.toHaveBeenCalled();
    await h.release();
    await h.tick(input);
    expect(h.admit).toHaveBeenCalledOnce();
  },
);

it("leaves operator, API, lease-free and unrelated jobs on the normal admission path", async () => {
  const h = await hostChange("data-manager");
  await h.tick({ kind: "notable-places-build" }, "cli");
  await h.tick({ kind: "notable-places-build" }, "api");
  await h.tick({ kind: "traffic-live" });
  await h.tick({ kind: "traffic-predicted" });
  expect(h.admit).toHaveBeenCalledTimes(4);
});

it("defers only the periodic notable-places refresh until the next tick", async () => {
  const h = await hostChange("data-manager");
  const logger = { info: vi.fn(), warn: vi.fn() };
  const schedule = scheduleNotablePlaces({
    sql: { unsafe: async () => [{ exists: false }] } as never,
    runtimeState: createNotablePlacesRuntimeState(),
    operationLock: { inFlight: false, run: (work) => work() },
    logger,
    cronExpression: "0 2 1 * *",
    runOwned: async (trigger) => {
      await h.tick({ kind: "notable-places-build" }, trigger);
    },
  });
  cleanups.push(schedule.stop);
  const refresh = scheduledJobs.find((job) => job.name === "notable-places-refresh");
  if (!refresh) throw Error("Missing periodic refresh");
  await refresh.trigger();
  expect(h.admit).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
  expect(logger.info).toHaveBeenCalledExactlyOnceWith({}, expect.stringContaining("deferred"));
  await h.release();
  await refresh.trigger();
  expect(h.admit).toHaveBeenCalledExactlyOnceWith(
    { kind: "notable-places-build" },
    expect.objectContaining({ trigger: "cron" }),
  );
  await schedule.buildIfMissingOrOutdated();
  expect(h.admit).toHaveBeenLastCalledWith(
    { kind: "notable-places-build" },
    expect.objectContaining({ trigger: "bootstrap" }),
  );
});
