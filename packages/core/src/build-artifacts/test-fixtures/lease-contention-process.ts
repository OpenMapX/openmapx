/** One host-CLI or data-manager process contending for the shared lease store. */
import { randomUUID } from "node:crypto";
import {
  dataManagerLeaseBackend,
  type LeaseBackend,
  localLeaseBackend,
  openLeaseStore,
  TargetBusyError,
} from "../lease-store";

const input = JSON.parse(process.argv[2] ?? "") as {
  directory: string;
  role: "host-cli" | "data-manager";
  targets: string[];
  rounds: number;
};
const store = openLeaseStore({ directory: input.directory, purpose: input.role });
const leases: LeaseBackend =
  input.role === "data-manager"
    ? dataManagerLeaseBackend(store, () => input.targets)
    : localLeaseBackend(store);
const won: number[] = [];
const refusedBy: string[] = [];
for (let round = 0; round < input.rounds; round++) {
  const owner = {
    executor: input.role,
    principal: input.role,
    executionId: randomUUID(),
    operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 60_000,
  };
  try {
    const lease = await leases.acquire({
      owner,
      ownerKind: input.role === "data-manager" ? "transit-sync" : "backup.create",
      targets: input.targets,
    });
    won.push(round);
    // Hold it across a few lock cycles of the other process before letting go.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await leases.settle({
      leaseId: lease.leaseId,
      key: null,
      settlement: {
        identity: owner,
        outcome: "failed_without_effect",
        publication: "not_started",
        terminalReceiptDigest: "c".repeat(64),
      },
    });
    await leases.release({ leaseId: lease.leaseId });
    // Leave the target free for a moment so the other process gets turns too.
    await new Promise((resolve) => setTimeout(resolve, 5));
  } catch (error) {
    if (!(error instanceof TargetBusyError)) throw error;
    refusedBy.push(error.holder.owner.executor);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
process.stdout.write(JSON.stringify({ won, refusedBy }));
