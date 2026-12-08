/**
 * Taking over the host lease of a host-CLI release attempt that was killed.
 * Such an attempt ran in the CLI's own process, so no agent resolves it. The
 * attempt file names the launcher container it ran in: once that container no
 * longer runs, the attempt is gone and its lease can be settled and released.
 * An attempt started outside the launcher names no container, and nothing can
 * tell whether it still runs: the operator confirms it with `control resolve`.
 */
import { readFileSync } from "node:fs";
import { agentStoreLeases, type LeaseSettlement } from "@openmapx/core/build-artifacts";
import type { ExecutionRef } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";

const CONTAINER_ID = /^[a-f0-9]{64}$/;
/** Files Docker bind-mounts from the container's own directory into every container. */
const CONTAINER_FILES = new Set(["/etc/hostname", "/etc/hosts", "/etc/resolv.conf"]);
const TAKEOVER_KINDS = new Set(["release.finish", "release.revert"]);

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
 * The id of the container this process runs in: the 64-hex id in the
 * `/containers/<id>/` source of its hostname, hosts or resolv.conf mount,
 * confirmed by Docker. Null outside a container, or when Docker does not
 * confirm it.
 */
export async function ownContainerId(
  input: { mountinfo?: string; inspectId?: (id: string) => Promise<string | null> } = {},
): Promise<string | null> {
  const mountinfo = input.mountinfo ?? readMountinfo();
  if (!mountinfo) return null;
  const ids = new Set<string>();
  for (const line of mountinfo.split("\n")) {
    const fields = line.split(" ");
    const [, , , source, target] = fields;
    if (!source || !target || !CONTAINER_FILES.has(target)) continue;
    const id = source.match(/\/containers\/([a-f0-9]{64})\//)?.[1];
    if (id) ids.add(id);
  }
  const [id] = ids;
  if (ids.size !== 1 || !id) return null;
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

async function dockerContainerRunning(id: string): Promise<boolean> {
  const running = await services.dockerContainerRunning(id);
  if (running === undefined)
    throw new Error(`Docker cannot say whether launcher container ${id} still runs.`);
  return running;
}

/**
 * Settles and releases the host lease `leaseId` of a killed host-CLI release
 * attempt: every child first, then the root, each with `settlement` of its
 * own execution. A lease that is gone (also after an operator released it
 * with `control resolve`) needs no take-over.
 */
export async function takeOverDeadHostAttempt(input: {
  infraDir: string;
  leaseId: string;
  launcherContainerId: string | null;
  settlement: (owner: ExecutionRef) => LeaseSettlement;
  containerRunning?: (id: string) => Promise<boolean>;
}): Promise<{ tookOver: boolean; operationKey: string | null }> {
  const leases = agentStoreLeases(input.infraDir, "host-cli");
  const lease = await leases.read(input.leaseId);
  if (!lease) return { tookOver: false, operationKey: null };
  const operationKey = lease.owner.operationKey;
  if (lease.owner.executor !== "host-cli" || !TAKEOVER_KINDS.has(lease.ownerKind))
    throw new Error(
      `The lease ${input.leaseId} of ${operationKey} is not a host release attempt's (${lease.ownerKind} by ${lease.owner.executor}); it is left as it is.`,
    );
  if (input.launcherContainerId === null) throw new HostAttemptStillRunning(operationKey, null);
  if (!CONTAINER_ID.test(input.launcherContainerId))
    throw new Error(`Invalid launcher container id: ${input.launcherContainerId}`);
  if (await (input.containerRunning ?? dockerContainerRunning)(input.launcherContainerId))
    throw new HostAttemptStillRunning(operationKey, input.launcherContainerId);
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
        settlement: input.settlement(child.execution as ExecutionRef),
      });
  if (lease.state !== "settled")
    await leases.settle({
      leaseId: lease.leaseId,
      key: null,
      settlement: input.settlement(lease.owner as ExecutionRef),
    });
  await leases.release({ leaseId: lease.leaseId });
  return { tookOver: true, operationKey };
}
