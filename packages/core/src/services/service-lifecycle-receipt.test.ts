import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cancelControlExecution,
  restoreAdmittedControlExecution,
  retainAdmittedControlExecution,
} from "../build-artifacts/execution-record";
import { AnchoredDirectory } from "../build-artifacts/filesystem";
import { leaseStoreDirectory, openLeaseStore } from "../build-artifacts/lease-store";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "../build-artifacts/private-records";
import {
  acquireArtifactTargetLease,
  closeArtifactTargetLeaseHandle,
  restoreArtifactTargetLeaseForSettlement,
} from "../build-artifacts/target-lease";
import {
  createControlRootOperationKey,
  executionFingerprint,
  hostServiceLifecycleFingerprint,
} from "../ops";
import { withConfigurationGenerationWriter } from "./configuration-generation";
import {
  openServiceLifecycleReceipt,
  readServiceLifecycleReceipt,
  type ServiceLifecycleReceipt,
  withServiceLifecycleReceiptAuthority,
  withVerifiedLifecycleOwnership,
} from "./service-lifecycle-receipt";

let root: string;
const revision = `cfg1_${"a".repeat(43)}`;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "omx-lifecycle-receipt-"));
  mkdirSync(join(root, "data"), { mode: 0o755 });
  await provisionControlDirectories(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
async function owner() {
  const installation = openControlInstallation({
    infraDir: root,
    role: "host-cli",
    serviceIds: ["alpha", "beta"],
  });
  const operation = {
    kind: "service.update" as const,
    serviceId: "alpha",
    expectedConfigurationRevisionId: revision,
  };
  const deadlineAt = Date.now() + 60_000,
    operationFingerprint = hostServiceLifecycleFingerprint(operation);
  const execution = {
    executor: "host-cli" as const,
    principal: "host-cli" as const,
    executionId: randomUUID(),
    operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    deadlineAt,
    operationFingerprint,
    fingerprint: executionFingerprint({ kind: operation.kind, operationFingerprint, deadlineAt }),
  };
  const authority = await retainAdmittedControlExecution(installation, {
    operation,
    execution,
    kind: operation.kind,
    admittedAt: deadlineAt - 60_000,
    requestedDeadlineAt: deadlineAt,
    serviceIds: ["alpha", "beta"],
  });
  return { installation, authority, execution };
}
function options(execution: Awaited<ReturnType<typeof owner>>["execution"]) {
  return {
    dataRoot: join(root, "data"),
    execution,
    serviceIds: ["alpha"],
    action: "update" as const,
    noDeps: false,
    coordinatorMode: "ensure-running" as const,
    expectedRevisionId: revision,
    seedRevisionId: revision,
  };
}
it("signs exact seed and checkpoints only with the live writer and physical target owner", async () => {
  const o = await owner();
  let lease: Awaited<ReturnType<typeof acquireArtifactTargetLease>> | undefined;
  try {
    lease = await acquireArtifactTargetLease({
      owner: o.authority,
      serviceIds: ["alpha", "beta"],
    });
    const held = lease;
    const store = await withServiceLifecycleReceiptAuthority(o.authority, () =>
      openServiceLifecycleReceipt(options(o.execution)),
    );
    const seed = await store.read();
    expect(seed.commit).toBe("seed_committed");
    await withConfigurationGenerationWriter(root, (writer) =>
      withVerifiedLifecycleOwnership(
        { writer, lease: held, authority: o.authority },
        async (ownership) => {
          await store.checkpoint(0, { ...seed, phase: "pins_validated", sequence: 1 }, ownership);
          await expect(
            store.checkpoint(0, { ...seed, phase: "pulled", sequence: 1 }, ownership),
          ).rejects.toThrow();
        },
      ),
    );
    expect((await readServiceLifecycleReceipt(options(o.execution))).phase).toBe("pins_validated");
    const path = join(root, "state/host/lifecycle", `${o.execution.operationKey}.json`),
      original = readFileSync(path);
    const tampered = JSON.parse(original.toString());
    tampered.current.receipt.finalRevisionId = revision;
    writeFileSync(path, JSON.stringify(tampered), { mode: 0o600 });
    await expect(readServiceLifecycleReceipt(options(o.execution))).rejects.toThrow();
  } finally {
    if (lease) closeArtifactTargetLeaseHandle(lease);
    closeControlInstallation(o.installation);
  }
});
it("rejects a foreign data root before creating any shared receipt", async () => {
  const o = await owner(),
    foreign = join(root, "foreign");
  mkdirSync(foreign, { mode: 0o755 });
  try {
    await expect(
      withServiceLifecycleReceiptAuthority(o.authority, () =>
        openServiceLifecycleReceipt({ ...options(o.execution), dataRoot: foreign }),
      ),
    ).rejects.toThrow();
    expect(existsSync(join(root, "state/host/lifecycle"))).toBe(false);
  } finally {
    closeControlInstallation(o.installation);
  }
});
it("rejects targets outside the original admitted closure before creating a receipt", async () => {
  const o = await owner();
  try {
    await expect(
      withServiceLifecycleReceiptAuthority(o.authority, () =>
        openServiceLifecycleReceipt({ ...options(o.execution), serviceIds: ["foreign"] }),
      ),
    ).rejects.toThrow();
  } finally {
    closeControlInstallation(o.installation);
  }
});
it("refuses a final revision that the owned writer did not commit", async () => {
  const o = await owner();
  let lease: Awaited<ReturnType<typeof acquireArtifactTargetLease>> | undefined;
  try {
    lease = await acquireArtifactTargetLease({
      owner: o.authority,
      serviceIds: ["alpha", "beta"],
    });
    const held = lease;
    const store = await withServiceLifecycleReceiptAuthority(o.authority, () =>
      openServiceLifecycleReceipt(options(o.execution)),
    );
    await withConfigurationGenerationWriter(root, (writer) =>
      withVerifiedLifecycleOwnership(
        { writer, lease: held, authority: o.authority },
        async (ownership) => {
          const seed = await store.read();
          await store.checkpoint(0, { ...seed, sequence: 1, phase: "pins_validated" }, ownership);
          await store.checkpoint(1, { ...seed, sequence: 2, phase: "pulled" }, ownership);
          await expect(
            store.checkpoint(
              2,
              {
                ...seed,
                sequence: 3,
                phase: "generation_committed",
                commit: "final_committed",
                finalRevisionId: `cfg1_${"b".repeat(43)}`,
              },
              ownership,
            ),
          ).rejects.toThrow();
        },
      ),
    );
  } finally {
    if (lease) closeArtifactTargetLeaseHandle(lease);
    closeControlInstallation(o.installation);
  }
});
async function withPinsValidatedReceipt(
  run: (context: {
    o: Awaited<ReturnType<typeof owner>>;
    lease: Awaited<ReturnType<typeof acquireArtifactTargetLease>>;
    store: Awaited<ReturnType<typeof openServiceLifecycleReceipt>>;
    receipt: ServiceLifecycleReceipt;
  }) => Promise<void>,
) {
  const o = await owner();
  let lease: Awaited<ReturnType<typeof acquireArtifactTargetLease>> | undefined;
  try {
    const held = await acquireArtifactTargetLease({
      owner: o.authority,
      serviceIds: ["alpha", "beta"],
    });
    lease = held;
    const store = await withServiceLifecycleReceiptAuthority(o.authority, () =>
      openServiceLifecycleReceipt(options(o.execution)),
    );
    const receipt = await withConfigurationGenerationWriter(root, (writer) =>
      withVerifiedLifecycleOwnership(
        { writer, lease: held, authority: o.authority },
        async (ownership) => {
          const seed = await store.read();
          const next = { ...seed, sequence: 1, phase: "pins_validated" as const };
          await store.checkpoint(0, next, ownership);
          return next;
        },
      ),
    );
    await run({ o, lease: held, store, receipt });
  } finally {
    if (lease) closeArtifactTargetLeaseHandle(lease);
    closeControlInstallation(o.installation);
  }
}
function failedReceipt(receipt: ServiceLifecycleReceipt): ServiceLifecycleReceipt {
  return {
    ...receipt,
    sequence: receipt.sequence + 1,
    phase: "failed",
    failure: { reason: "pull", failedServiceIds: ["alpha"] },
  };
}
it("records containment for a cancelled lease that can no longer take ownership", async () => {
  await withPinsValidatedReceipt(async ({ o, lease, store, receipt }) => {
    await cancelControlExecution(o.authority);
    await withConfigurationGenerationWriter(root, async (writer) => {
      await expect(
        withVerifiedLifecycleOwnership(
          { writer, lease, authority: o.authority },
          async () => undefined,
        ),
      ).rejects.toThrow();
      await store.recordContainment(receipt.sequence, failedReceipt(receipt), {
        writer,
        lease,
        authority: o.authority,
      });
    });
    await expect(
      withServiceLifecycleReceiptAuthority(o.authority, () => store.read()),
    ).resolves.toMatchObject({ phase: "failed", failure: { reason: "pull" } });
  });
});
it("records containment for a lease past its deadline", async () => {
  await withPinsValidatedReceipt(async ({ o, lease, store, receipt }) => {
    vi.spyOn(Date, "now").mockReturnValue(o.execution.deadlineAt + 1);
    await withConfigurationGenerationWriter(root, async (writer) => {
      await expect(
        withVerifiedLifecycleOwnership(
          { writer, lease, authority: o.authority },
          async () => undefined,
        ),
      ).rejects.toThrow();
      await store.recordContainment(
        receipt.sequence,
        { ...failedReceipt(receipt), phase: "unknown", followUp: "unknown" },
        { writer, lease, authority: o.authority },
      );
    });
    await expect(
      withServiceLifecycleReceiptAuthority(o.authority, () => store.read()),
    ).resolves.toMatchObject({ phase: "unknown" });
  });
});
it("refuses containment from a lease restored for settlement", async () => {
  await withPinsValidatedReceipt(async ({ o, store, receipt }) => {
    const settlement = restoreArtifactTargetLeaseForSettlement(o.authority);
    try {
      await withConfigurationGenerationWriter(root, (writer) =>
        expect(
          store.recordContainment(receipt.sequence, failedReceipt(receipt), {
            writer,
            lease: settlement,
            authority: o.authority,
          }),
        ).rejects.toThrow("Recovered lease permits settlement only"),
      );
    } finally {
      closeArtifactTargetLeaseHandle(settlement);
    }
    await expect(
      withServiceLifecycleReceiptAuthority(o.authority, () => store.read()),
    ).resolves.toMatchObject({ phase: "pins_validated", sequence: receipt.sequence });
  });
});
it.each([
  "prepared",
  "pins_validated",
  "pulled",
  "generation_committed",
  "hardlinks_applied",
  "recreated",
  "complete",
] as const)("refuses to record phase %s as containment", async (phase) => {
  await withPinsValidatedReceipt(async ({ o, lease, store, receipt }) => {
    await withConfigurationGenerationWriter(root, (writer) =>
      expect(
        store.recordContainment(
          receipt.sequence,
          { ...receipt, sequence: receipt.sequence + 1, phase },
          { writer, lease, authority: o.authority },
        ),
      ).rejects.toThrow("Lifecycle containment records only failed or unknown phases"),
    );
    await expect(
      withServiceLifecycleReceiptAuthority(o.authority, () => store.read()),
    ).resolves.toMatchObject({ phase: "pins_validated", sequence: receipt.sequence });
  });
});
it("refuses containment from a writer that is no longer live", async () => {
  await withPinsValidatedReceipt(async ({ o, lease, store, receipt }) => {
    const released = await withConfigurationGenerationWriter(root, async (writer) => writer);
    await expect(
      store.recordContainment(receipt.sequence, failedReceipt(receipt), {
        writer: released,
        lease,
        authority: o.authority,
      }),
    ).rejects.toThrow("Configuration writer is not available");
  });
});
it.each([false, true])(
  "repairs only the original signed lifecycle publication after restart with shared commit=%s",
  async (committed) => {
    const o = await owner();
    let lease: Awaited<ReturnType<typeof acquireArtifactTargetLease>> | undefined;
    let restarted: ReturnType<typeof openControlInstallation> | undefined;
    try {
      lease = await acquireArtifactTargetLease({
        owner: o.authority,
        serviceIds: ["alpha", "beta"],
      });
      const held = lease;
      const store = await withServiceLifecycleReceiptAuthority(o.authority, () =>
        openServiceLifecycleReceipt(options(o.execution)),
      );
      const write = AnchoredDirectory.prototype.write;
      let interrupted = false;
      const fault = vi.spyOn(AnchoredDirectory.prototype, "write").mockImplementation(function (
        this: AnchoredDirectory,
        name,
        bytes,
        ...args
      ) {
        if (!interrupted) {
          const value = JSON.parse(String(bytes));
          if (
            committed
              ? name === `lifecycle-${o.execution.operationKey}.json` &&
                value.sequence === 1 &&
                value.pending === null
              : name === `${o.execution.operationKey}.json` &&
                value.current?.receipt?.sequence === 1
          ) {
            interrupted = true;
            throw Error("Synthetic lifecycle filesystem interruption");
          }
        }
        return write.call(this, name, bytes, ...args);
      });
      await expect(
        withConfigurationGenerationWriter(root, (writer) =>
          withVerifiedLifecycleOwnership(
            { writer, lease: held, authority: o.authority },
            async (ownership) => {
              const seed = await store.read();
              await store.checkpoint(
                0,
                { ...seed, sequence: 1, phase: "pins_validated" },
                ownership,
              );
            },
          ),
        ),
      ).rejects.toThrow("Synthetic lifecycle filesystem interruption");
      expect(interrupted).toBe(true);
      fault.mockRestore();
      closeArtifactTargetLeaseHandle(lease);
      lease = undefined;
      closeControlInstallation(o.installation);
      restarted = openControlInstallation({
        infraDir: root,
        role: "host-cli",
        serviceIds: ["alpha", "beta"],
      });
      const authority = await restoreAdmittedControlExecution(restarted, o.execution);
      // An unscoped read never repairs a private high-water mark.
      await expect(readServiceLifecycleReceipt(options(o.execution))).rejects.toThrow();
      const recovered = withServiceLifecycleReceiptAuthority(authority, () =>
        readServiceLifecycleReceipt(options(o.execution)),
      );
      if (committed) {
        await expect(recovered).resolves.toMatchObject({
          phase: "pins_validated",
          sequence: 1,
          finalRevisionId: null,
        });
        await expect(readServiceLifecycleReceipt(options(o.execution))).resolves.toMatchObject({
          phase: "pins_validated",
          sequence: 1,
        });
      } else await expect(recovered).rejects.toThrow();
      expect(
        openLeaseStore({ directory: leaseStoreDirectory(root), purpose: "test" })
          .list()
          .flatMap((value) => value.targets),
      ).toContain("alpha");
    } finally {
      if (lease) closeArtifactTargetLeaseHandle(lease);
      if (restarted) closeControlInstallation(restarted);
      else closeControlInstallation(o.installation);
    }
  },
);
