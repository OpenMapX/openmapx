import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createControlRootOperationKey } from "../ops/control-root-key";
import { type ExecutionRef, executionFingerprint } from "../ops/execution-identity";
import { hostServiceLifecycleFingerprint } from "../ops/fingerprint";
import * as control from "./index";

afterEach(() => vi.restoreAllMocks());
it("refuses a service start by Data Manager before any child can be authorized", async () => {
  const root = mkdtempSync(join(tmpdir(), "omx-late-phase-"));
  mkdirSync(join(root, "data"), { mode: 0o700 });
  await control.provisionControlDirectories(root);
  const dm = control.openControlInstallation({
    infraDir: root,
    role: "data-manager",
    serviceIds: ["motis"],
  });
  const admittedAt = Date.now(),
    deadlineAt = admittedAt + 10 * 60000 + 30000;
  const operation = {
      kind: "service.start" as const,
      serviceId: "motis",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    },
    operationFingerprint = hostServiceLifecycleFingerprint(operation);
  const owner: ExecutionRef = {
    executor: "data-manager",
    principal: "api",
    executionId: randomUUID(),
    operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
  };
  try {
    await expect(
      control.retainAdmittedControlExecution(dm, {
        requestedDeadlineAt: deadlineAt,
        execution: owner,
        admittedAt,
        operation,
        kind: operation.kind,
        serviceIds: ["motis"],
      }),
    ).rejects.toThrow("Unsupported fixed control operation");
  } finally {
    control.closeControlInstallation(dm);
    rmSync(root, { recursive: true, force: true });
  }
});
