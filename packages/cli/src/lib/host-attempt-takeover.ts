/**
 * Taking over the host lease of a host-CLI release attempt, or of a
 * `backup restore-instance` run, that was killed. Such an attempt ran in the
 * CLI's own process, so no agent resolves it. The attempt file (the progress
 * file of a restore-instance run, the staged attempt of an `update apply`
 * that had not published its update) names the launcher container it ran in:
 * once that container no
 * longer runs, the attempt is gone and its lease can be settled and released.
 * An attempt started outside the launcher names no container, and nothing can
 * tell whether it still runs: the operator confirms it with `control resolve`.
 */
import { readFileSync } from "node:fs";
import {
  agentStoreLeases,
  type LeaseSettlement,
  type StoredLeaseRecord,
} from "@openmapx/core/build-artifacts";
import type { ExecutionRef } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";

const CONTAINER_ID = /^[a-f0-9]{64}$/;
/** The files Docker bind-mounts from the container's own directory, by mount point. */
const CONTAINER_FILES: Readonly<Record<string, string>> = {
  "/etc/hostname": "hostname",
  "/etc/hosts": "hosts",
  "/etc/resolv.conf": "resolv.conf",
};
/**
 * The host leases a later run may take over: a release attempt's, and a
 * `backup restore-instance` run's, which has a kind of its own so that no
 * lease of a plain `backup restore` ever qualifies.
 */
export const RESTORE_INSTANCE_LEASE_KIND = "backup.restore-instance";
/** The host lease of an `update apply` attempt, which `update finish` and `update revert` take over. */
export const HOST_APPLY_LEASE_KIND = "release.apply";
const TAKEOVER_KINDS = new Set([
  HOST_APPLY_LEASE_KIND,
  "release.finish",
  "release.revert",
  RESTORE_INSTANCE_LEASE_KIND,
]);

async function inspectContainerId(id: string): Promise<string | null> {
  const result = await execa("docker", ["container", "inspect", "--format", "{{.Id}}", id], {
    ...cliProcessOptions(15_000),
    reject: false,
  });
  return result.exitCode === 0 ? String(result.stdout ?? "").trim() : null;
}

function readMountinfo(): string | null {
  try {
    return readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return null;
  }
}

/**
 * The id of the container this process runs in: the 64-hex id of its
 * `/etc/hostname` mount, whose root ends in `/containers/<id>/hostname`,
 * confirmed by Docker. The hosts and resolv.conf mounts only check it: one
 * that names another container, or the same file of none, gives null. Null
 * outside a container, or when Docker does not confirm it.
 */
export async function ownContainerId(
  input: { mountinfo?: string; inspectId?: (id: string) => Promise<string | null> } = {},
): Promise<string | null> {
  const mountinfo = input.mountinfo ?? readMountinfo();
  if (!mountinfo) return null;
  const named = new Map<string, Set<string | null>>();
  for (const line of mountinfo.split("\n")) {
    const [, , , root, target] = line.split(" ");
    const file = target === undefined ? undefined : CONTAINER_FILES[target];
    if (!root || !file) continue;
    const id = root.match(/\/containers\/([a-f0-9]{64})\/([^/]+)$/);
    const ids = named.get(file) ?? new Set();
    ids.add(id?.[2] === file ? (id[1] ?? null) : null);
    named.set(file, ids);
  }
  const anchor = [...(named.get("hostname") ?? [])];
  const id = anchor.length === 1 ? anchor[0] : null;
  if (!id) return null;
  for (const ids of named.values()) if (ids.size !== 1 || !ids.has(id)) return null;
  const confirmed = await (input.inspectId ?? inspectContainerId)(id);
  return confirmed === id ? id : null;
}

/** The earlier attempt may still run; nothing was written. */
export class HostAttemptStillRunning extends Error {
  readonly operationKey: string;
  /** Null: the attempt was started outside the launcher (a checkout's `pnpm openmapx`, update-smoke, `restore-instance --local-release`), so nothing can tell whether it still runs. */
  readonly containerId: string | null;
  constructor(operationKey: string, containerId: string | null) {
    super(
      containerId
        ? `The interrupted attempt ${operationKey} still runs in launcher container ${containerId}.`
        : `The interrupted attempt ${operationKey} was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run openmapx control resolve --op ${operationKey} --as failed and repeat this command.`,
    );
    this.name = "HostAttemptStillRunning";
    this.operationKey = operationKey;
    this.containerId = containerId;
  }
}

/** Whether the launcher container `id` runs, as Docker says; throws when Docker cannot say. */
export async function launcherContainerRunning(id: string): Promise<boolean> {
  const running = await services.dockerContainerRunning(id);
  if (running === undefined)
    throw new Error(`Docker cannot say whether launcher container ${id} still runs.`);
  return running;
}

/** The lease an attempt took, as its record names it: its command's kinds and its owner's deadline. */
export interface HostAttemptLease {
  ownerKinds: readonly string[];
  deadlineAt: number;
}

/** Whether `lease` is the host lease the attempt that names it took. */
export function hostLeaseMatches(lease: StoredLeaseRecord, expected: HostAttemptLease): boolean {
  return (
    lease.owner.executor === "host-cli" &&
    expected.ownerKinds.includes(lease.ownerKind) &&
    lease.owner.deadlineAt === expected.deadlineAt
  );
}

/**
 * Settles and releases the host lease `leaseId` of a killed host-CLI release
 * attempt or restore-instance run: every child first, then the root, each with `settlement` of its
 * own execution. A lease that is gone (also after an operator released it
 * with `control resolve`, or another command took it over meanwhile) needs
 * no take-over. With `attemptLease`, a lease that is not the one the attempt
 * recorded is left as it is.
 */
export async function takeOverDeadHostAttempt(input: {
  infraDir: string;
  leaseId: string;
  launcherContainerId: string | null;
  attemptLease?: HostAttemptLease;
  /** Only after verifying the lease and the death of its launcher. */
  beforeRelease?: (lease: StoredLeaseRecord) => Promise<void>;
  settlement: (owner: ExecutionRef) => LeaseSettlement;
  containerRunning?: (id: string) => Promise<boolean>;
}): Promise<{ tookOver: boolean; operationKey: string | null }> {
  const leases = agentStoreLeases(input.infraDir, "host-cli");
  const lease = await leases.read(input.leaseId);
  if (!lease) return { tookOver: false, operationKey: null };
  const operationKey = lease.owner.operationKey;
  if (lease.owner.executor !== "host-cli" || !TAKEOVER_KINDS.has(lease.ownerKind))
    throw new Error(
      `The lease ${input.leaseId} of ${operationKey} is not a host release attempt's or a restore-instance run's (${lease.ownerKind} by ${lease.owner.executor}); it is left as it is.`,
    );
  if (input.attemptLease && !hostLeaseMatches(lease, input.attemptLease))
    throw new Error(
      `The lease ${input.leaseId} is held by ${lease.ownerKind} ${operationKey}, not by the attempt that names it; it is left as it is.`,
    );
  if (input.launcherContainerId === null) throw new HostAttemptStillRunning(operationKey, null);
  if (!CONTAINER_ID.test(input.launcherContainerId))
    throw new Error(`Invalid launcher container id: ${input.launcherContainerId}`);
  if (await (input.containerRunning ?? launcherContainerRunning)(input.launcherContainerId))
    throw new HostAttemptStillRunning(operationKey, input.launcherContainerId);
  await input.beforeRelease?.(lease);
  try {
    await settleAndRelease(leases, lease, input.settlement);
  } catch (error) {
    // Another command took the same dead attempt's lease over meanwhile.
    if ((await leases.read(input.leaseId)) === undefined) return { tookOver: false, operationKey };
    throw error;
  }
  return { tookOver: true, operationKey };
}

/** Settles every child of `lease`, deepest first, then its root, and releases it. */
async function settleAndRelease(
  leases: ReturnType<typeof agentStoreLeases>,
  lease: StoredLeaseRecord,
  settlement: (owner: ExecutionRef) => LeaseSettlement,
): Promise<void> {
  const depth = (key: string | null): number => {
    let count = 0;
    for (let parent = key; parent !== null && count <= lease.children.length; count += 1)
      parent = lease.children.find((child) => child.key === parent)?.parentKey ?? null;
    return count;
  };
  const children = [...lease.children].sort((a, b) => depth(b.key) - depth(a.key));
  for (const child of children)
    if (child.state !== "settled")
      await leases.settle({
        leaseId: lease.leaseId,
        key: child.key,
        settlement: settlement(child.execution as ExecutionRef),
      });
  if (lease.state !== "settled")
    await leases.settle({
      leaseId: lease.leaseId,
      key: null,
      settlement: settlement(lease.owner as ExecutionRef),
    });
  await leases.release({ leaseId: lease.leaseId });
}
