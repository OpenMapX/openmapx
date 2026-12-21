import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  bindControlChildPhase,
  consumeControlChildDispatch,
  hostDataCommandFingerprint,
  issueControlChildPhase,
  retainControlEffectReceipt,
  retainDataUpdatePlan,
  verifyControlEffectSettlement,
  writePrivateRecord,
} from "../../build-artifacts";
import { createDataUpdatePlan } from "../../build-artifacts/data-update-records";
import { retainAdmittedControlExecution } from "../../build-artifacts/execution-record";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "../../build-artifacts/private-records";
import { createControlRootOperationKey, executionFingerprint } from "../../ops";
import type { DataWorkflowReceipt } from "../../ops/job-evidence";
import { openAdminDataWorkflow } from "../admin-data-workflow";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const revisionId = `cfg1_${"A".repeat(43)}`;
async function fixture(builds?: ("osrm" | "otp")[]) {
  const root = mkdtempSync(join(tmpdir(), "omx-update-store-"));
  roots.push(root);
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await provisionControlDirectories(root);
  const installation = openControlInstallation({
    infraDir: root,
    role: "host-cli",
    serviceIds: ["data-manager"],
  });
  const operation = {
    kind: "data.update" as const,
    regionId: "europe/germany",
    countryCodes: [],
    ...(builds && { selection: { revisionId, steps: ["osm" as const], builds } }),
  };
  const admittedAt = Date.now(),
    deadlineAt = admittedAt + 60000,
    operationFingerprint = hostDataCommandFingerprint(operation);
  const execution = {
    executor: "host-cli" as const,
    principal: "host-cli" as const,
    executionId: randomUUID(),
    operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
  };
  const plan =
    builds &&
    createDataUpdatePlan({
      parent: execution,
      operation,
      revisionId,
      domain: "example.test",
      region: operation.regionId,
      countries: [],
      sourcesDigest: "b".repeat(64),
      serviceIds: ["data-manager"],
    });
  const authority = await retainAdmittedControlExecution(installation, {
    execution,
    operation,
    kind: operation.kind,
    admittedAt,
    requestedDeadlineAt: deadlineAt,
    reservations: plan?.dataChildren,
    serviceIds: ["data-manager"],
  });
  if (plan) retainDataUpdatePlan(authority, plan);
  return {
    plan,
    root,
    installation,
    execution,
    authority,
    options: {
      dataRoot: join(root, "data"),
      operationKey: execution.operationKey,
      fingerprint: execution.fingerprint,
      authority,
    },
  };
}
const initial = {
  version: 1 as const,
  phase: "osm" as const,
  children: [],
  completedBuildIds: [],
  failedBuildIds: [],
  skippedBuildIds: [],
};
it("reopens the exact indexed workflow and refuses another owner binding", async () => {
  const f = await fixture([]);
  try {
    const store = await openAdminDataWorkflow(f.options);
    expect(store.read()).toBeNull();
    await store.checkpoint(initial);
    const recovered = await openAdminDataWorkflow(f.options);
    expect(recovered.read()).toEqual(initial);
    await expect(
      openAdminDataWorkflow({ ...f.options, fingerprint: "f".repeat(64) }),
    ).rejects.toThrow();
    await expect(store.checkpoint({ ...initial, phase: "complete" })).rejects.toThrow();
    expect(store.read()).toEqual(initial);
  } finally {
    closeControlInstallation(f.installation);
  }
});

async function selectedFixture(builds: ("osrm" | "otp")[], issued = true) {
  const f = await fixture(builds);
  const slot = { phase: "osm" as const, ordinal: 0 };
  const { execution } = await bindControlChildPhase(f.authority, slot);
  if (issued) {
    const grant = await issueControlChildPhase(f.authority, slot);
    await consumeControlChildDispatch(grant.dispatchTicket);
  }
  const child = {
    step: slot.phase,
    operationKey: execution.operationKey,
    jobId: execution.executionId,
    deadlineAt: execution.deadlineAt,
    fingerprint: execution.fingerprint,
    status: "succeeded" as const,
  };
  const receipt: DataWorkflowReceipt = {
    ...initial,
    phase: "complete",
    children: [child],
    completedBuildIds: builds,
    revisionId: builds.length ? f.plan?.finalRevisionId : revisionId,
  };
  const settle = (dataWorkflow: DataWorkflowReceipt, completed = true) =>
    retainControlEffectReceipt(f.authority, {
      outcome: completed ? "committed" : "contained",
      publication: "committed",
      receipt: { kind: "ops-result", result: { completed, dataWorkflow } },
    });
  return { ...f, store: await openAdminDataWorkflow(f.options), child, receipt, settle };
}

it("refuses changed bindings, build results and generations at checkpoint and settlement", async () => {
  const f = await selectedFixture(["osrm", "otp"]);
  try {
    for (const change of [
      { children: [] },
      { children: [f.child, f.child] },
      { children: [{ ...f.child, deadlineAt: f.child.deadlineAt - 1 }] },
      { children: [{ ...f.child, fingerprint: "d".repeat(64) }] },
      { children: [{ ...f.child, jobId: randomUUID() }] },
      { completedBuildIds: ["osrm"] },
      { completedBuildIds: ["otp", "osrm"] },
      { completedBuildIds: ["osrm", "osrm"] },
      { completedBuildIds: ["osrm", "otp", "pelias"] },
      { revisionId },
    ]) {
      const altered = { ...f.receipt, ...change };
      await expect(f.store.checkpoint(altered)).rejects.toThrow();
      await expect(f.settle(altered)).rejects.toThrow();
    }
    expect(f.store.read()).toBeNull();
    await expect(f.settle(f.receipt)).rejects.toThrow();
    await f.store.checkpoint(f.receipt);
    await f.settle(f.receipt);
    await expect(verifyControlEffectSettlement(f.installation, f.execution)).resolves.toMatchObject(
      { outcome: "committed" },
    );
    writePrivateRecord(
      f.authority.installation,
      "observations",
      `data-workflow-${f.execution.operationKey}.json`,
      {
        version: 1,
        operationKey: f.execution.operationKey,
        fingerprint: f.execution.fingerprint,
        receipt: { ...f.receipt, revisionId },
      },
      false,
    );
    await expect(openAdminDataWorkflow(f.options)).rejects.toThrow();
    await expect(verifyControlEffectSettlement(f.installation, f.execution)).rejects.toThrow();
  } finally {
    closeControlInstallation(f.installation);
  }
});

it("keeps the original applied revision when no builds were selected", async () => {
  const f = await selectedFixture([]);
  try {
    await expect(
      f.store.checkpoint({ ...f.receipt, revisionId: f.plan?.finalRevisionId }),
    ).rejects.toThrow();
    await f.store.checkpoint(f.receipt);
    await f.settle(f.receipt);
    expect((await openAdminDataWorkflow(f.options)).read()).toEqual(f.receipt);
  } finally {
    closeControlInstallation(f.installation);
  }
});

it("cannot complete an unissued reservation", async () => {
  const f = await selectedFixture([], false);
  try {
    await expect(f.store.checkpoint(f.receipt)).rejects.toThrow();
    await expect(f.settle(f.receipt)).rejects.toThrow();
  } finally {
    closeControlInstallation(f.installation);
  }
});

it("contains only the retained build failure for the selected services", async () => {
  const f = await selectedFixture(["osrm", "otp"]);
  try {
    const failed = {
      ...f.receipt,
      phase: "build" as const,
      revisionId: undefined,
      completedBuildIds: ["osrm"],
      failedBuildIds: ["otp"],
    };
    await f.store.checkpoint(failed);
    await expect(f.settle({ ...failed, failedBuildIds: ["pelias"] }, false)).rejects.toThrow();
    await f.settle(failed, false);
    await expect(verifyControlEffectSettlement(f.installation, f.execution)).resolves.toMatchObject(
      { outcome: "contained" },
    );
  } finally {
    closeControlInstallation(f.installation);
  }
});

it("does not settle a selected update with another command's success or a nonexistent build failure", async () => {
  const f = await selectedFixture([]);
  try {
    await expect(
      retainControlEffectReceipt(f.authority, {
        outcome: "committed",
        publication: "committed",
        receipt: { kind: "fixed-cli-exit", args: [], exitCode: 0 },
      }),
    ).rejects.toThrow();
    const beforeLink = { ...initial, phase: "build" as const, children: [f.child] };
    await f.store.checkpoint(beforeLink);
    await expect(f.settle(beforeLink, false)).rejects.toThrow();
  } finally {
    closeControlInstallation(f.installation);
  }
});

it("reads a legacy workflow without authorizing any new progress", async () => {
  const f = await fixture();
  try {
    writePrivateRecord(
      f.authority.installation,
      "observations",
      `data-workflow-${f.execution.operationKey}.json`,
      {
        version: 1,
        operationKey: f.execution.operationKey,
        fingerprint: f.execution.fingerprint,
        receipt: initial,
      },
      true,
    );
    const store = await openAdminDataWorkflow(f.options);
    expect(store.read()).toEqual(initial);
    await expect(store.checkpoint({ ...initial, phase: "build" })).rejects.toThrow();
    expect(store.read()).toEqual(initial);
  } finally {
    closeControlInstallation(f.installation);
  }
});
