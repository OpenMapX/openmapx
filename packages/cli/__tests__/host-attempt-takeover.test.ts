import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  createControlRootOperationKey,
  type ExecutionRef,
  executionFingerprint,
} from "@openmapx/core/ops";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseLeaseTree } from "../../core/src/build-artifacts/__fixtures__/release-lease-tree";
import {
  HostAttemptStillRunning,
  ownContainerId,
  takeOverDeadHostAttempt,
} from "../src/lib/host-attempt-takeover";

const recordedId = "13c34b8c0880f6d122cdc77dd7b7e0ba2a2999a68a1e9599feee938304796c96";
const otherId = "f".repeat(64);
/** `/proc/self/mountinfo` as read inside a container Docker started (overlay2, root filesystem on /dev/vda1). */
const recordedMountinfo = [
  "1001 980 0:52 / / rw,relatime master:500 - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l/ABC:/var/lib/docker/overlay2/l/DEF,upperdir=/var/lib/docker/overlay2/123/diff,workdir=/var/lib/docker/overlay2/123/work",
  "1002 1001 0:55 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  "1003 1001 0:56 / /dev rw,nosuid - tmpfs tmpfs rw,size=65536k,mode=755",
  `1010 1001 254:1 /var/lib/docker/containers/${otherId}/data /srv/openmapx/infra/docker/state rw,relatime - ext4 /dev/vda1 rw`,
  `1015 1001 254:1 /var/lib/docker/containers/${recordedId}/resolv.conf /etc/resolv.conf rw,relatime - ext4 /dev/vda1 rw`,
  `1016 1001 254:1 /var/lib/docker/containers/${recordedId}/hostname /etc/hostname rw,relatime - ext4 /dev/vda1 rw`,
  `1017 1001 254:1 /var/lib/docker/containers/${recordedId}/hosts /etc/hosts rw,relatime - ext4 /dev/vda1 rw`,
  "1018 1001 0:5 /null /dev/null rw,nosuid - devtmpfs udev rw",
  "",
].join("\n");

let root: string;
let infraDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-takeover-"));
  infraDir = join(root, "infra/docker");
  mkdirSync(infraDir, { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const leaseStore = {
  get: (leaseId: string) =>
    control
      .openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" })
      .get(leaseId),
};
const backend = () =>
  control.localLeaseBackend(
    control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" }),
  );

function hostOwner(kind: string, operationKey?: string): ExecutionRef {
  const deadlineAt = Date.now() + 86_400_000;
  const operationFingerprint = createHash("sha256")
    .update(canonicalJson({ kind, targets: ["api", "web"] }))
    .digest("hex");
  return {
    executor: "host-cli",
    principal: "host-cli",
    executionId: randomUUID(),
    operationKey:
      operationKey ??
      createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
    operationFingerprint,
    deadlineAt,
    fingerprint: executionFingerprint({ kind, operationFingerprint, deadlineAt }),
  };
}

let dead: string;
async function heldHostRoot(input: { kind?: string; operationKey?: string } = {}) {
  const kind = input.kind ?? "release.finish";
  const lease = await backend().acquire({
    owner: hostOwner(kind, input.operationKey),
    ownerKind: kind,
    targets: ["api", "web"],
  });
  dead = lease.leaseId;
  return lease;
}
const acquireAll = (kind: string) =>
  backend().acquire({ owner: hostOwner(kind), ownerKind: kind, targets: ["api", "web"] });
const known = (owner: ExecutionRef) =>
  control.releaseLeaseSettlement(owner, {
    updateId: "c3b53fe4-ec04-4669-af04-3480b1831d83",
    attemptId: "91a43bb4-a933-446f-9e6d-acd436be53cc",
    outcome: "unknown",
  });

describe("the launcher container's own id", () => {
  it("reads the container id from mountinfo and confirms it", async () => {
    await expect(
      ownContainerId({ mountinfo: recordedMountinfo, inspectId: async (id) => id }),
    ).resolves.toBe(recordedId);
    await expect(
      ownContainerId({
        mountinfo: "0 0 0:1 / / rw - overlay overlay rw\n",
        inspectId: async () => null,
      }),
    ).resolves.toBeNull();
  });

  it("is null when Docker does not confirm the id", async () => {
    await expect(
      ownContainerId({ mountinfo: recordedMountinfo, inspectId: async () => null }),
    ).resolves.toBeNull();
    await expect(
      ownContainerId({ mountinfo: recordedMountinfo, inspectId: async () => otherId }),
    ).resolves.toBeNull();
  });

  it("is null when the container files name two containers", async () => {
    const ambiguous = recordedMountinfo.replace(
      `${recordedId}/hosts /etc/hosts`,
      `${otherId}/hosts /etc/hosts`,
    );
    const inspectId = vi.fn(async (id: string) => id);
    await expect(ownContainerId({ mountinfo: ambiguous, inspectId })).resolves.toBeNull();
    expect(inspectId).not.toHaveBeenCalled();
  });

  it("takes the id from the hostname mount only", async () => {
    const withoutHostname = recordedMountinfo
      .split("\n")
      .filter((line) => !line.includes(" /etc/hostname "))
      .join("\n");
    const inspectId = vi.fn(async (id: string) => id);
    await expect(ownContainerId({ mountinfo: withoutHostname, inspectId })).resolves.toBeNull();
    const onlyResolvConf = [
      "1001 980 0:52 / / rw,relatime - overlay overlay rw",
      `1015 1001 254:1 /var/lib/docker/containers/${recordedId}/resolv.conf /etc/resolv.conf rw,relatime - ext4 /dev/vda1 rw`,
      "",
    ].join("\n");
    await expect(ownContainerId({ mountinfo: onlyResolvConf, inspectId })).resolves.toBeNull();
    expect(inspectId).not.toHaveBeenCalled();
  });

  it("refuses a hostname root that does not end in the container's hostname file", async () => {
    const inspectId = vi.fn(async (id: string) => id);
    const unanchored = recordedMountinfo.replace(
      `/var/lib/docker/containers/${recordedId}/hostname /etc/hostname`,
      `/var/lib/docker/containers/${recordedId}/shared/hostname /etc/hostname`,
    );
    await expect(ownContainerId({ mountinfo: unanchored, inspectId })).resolves.toBeNull();
    const otherFile = recordedMountinfo.replace(
      `/var/lib/docker/containers/${recordedId}/hostname /etc/hostname`,
      `/var/lib/docker/containers/${recordedId}/hosts /etc/hostname`,
    );
    await expect(ownContainerId({ mountinfo: otherFile, inspectId })).resolves.toBeNull();
    expect(inspectId).not.toHaveBeenCalled();
  });

  it("is null when the hosts or resolv.conf mount names no container", async () => {
    const inspectId = vi.fn(async (id: string) => id);
    const hostsElsewhere = recordedMountinfo.replace(
      `/var/lib/docker/containers/${recordedId}/hosts /etc/hosts`,
      "/srv/hosts /etc/hosts",
    );
    await expect(ownContainerId({ mountinfo: hostsElsewhere, inspectId })).resolves.toBeNull();
    expect(inspectId).not.toHaveBeenCalled();
  });

  it("accepts the hostname mount alone", async () => {
    const onlyHostname = [
      "1001 980 0:52 / / rw,relatime - overlay overlay rw",
      `1016 1001 254:1 /var/lib/docker/containers/${recordedId}/hostname /etc/hostname rw,relatime - ext4 /dev/vda1 rw`,
      "",
    ].join("\n");
    await expect(
      ownContainerId({ mountinfo: onlyHostname, inspectId: async (id) => id }),
    ).resolves.toBe(recordedId);
  });
});

describe("taking over a dead host attempt", () => {
  it("settles and releases the lease of a dead attempt so a new lease on every service can be taken", async () => {
    const lease = await heldHostRoot({ kind: "release.revert" });
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: known,
        containerRunning: async () => false,
      }),
    ).resolves.toEqual({ tookOver: true, operationKey: lease.owner.operationKey });
    expect(leaseStore.get(dead)).toBeUndefined();
    await expect(acquireAll("release.revert")).resolves.toMatchObject({ state: "held" });
  });

  it("refuses to take over while the earlier launcher container still runs", async () => {
    const lease = await heldHostRoot();
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: known,
        containerRunning: async () => true,
      }),
    ).rejects.toMatchObject({
      operationKey: lease.owner.operationKey,
      containerId: otherId,
      message: `The interrupted attempt ${lease.owner.operationKey} still runs in launcher container ${otherId}.`,
    });
    expect(leaseStore.get(dead)?.state).toBe("held");
  });

  it("never takes over an attempt started outside the launcher, and names control resolve", async () => {
    await heldHostRoot({ operationKey: "opk1_outsideTheLauncher" });
    const containerRunning = vi.fn(async () => false);
    const refused = await takeOverDeadHostAttempt({
      infraDir,
      leaseId: dead,
      launcherContainerId: null,
      settlement: known,
      containerRunning,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HostAttemptStillRunning);
    expect(refused).toMatchObject({
      containerId: null,
      operationKey: "opk1_outsideTheLauncher",
      message: expect.stringContaining(
        "openmapx control resolve --op opk1_outsideTheLauncher --as failed",
      ),
    });
    expect(containerRunning).not.toHaveBeenCalled();
    expect(leaseStore.get(dead)?.state).toBe("held");
  });

  it("continues without a take-over once the operator released that lease", async () => {
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: "b563db83-2e93-4dd5-a996-c02dc677edc1",
        launcherContainerId: null,
        settlement: known,
      }),
    ).resolves.toEqual({ tookOver: false, operationKey: null });
  });

  it("takes over a dead restore-instance run's lease", async () => {
    const lease = await heldHostRoot({ kind: "backup.restore-instance" });
    const restoreSettlement = (owner: ExecutionRef) => ({
      identity: owner,
      outcome: "committed" as const,
      publication: "committed" as const,
      terminalReceiptDigest: "e".repeat(64),
    });
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: restoreSettlement,
        containerRunning: async () => false,
      }),
    ).resolves.toEqual({ tookOver: true, operationKey: lease.owner.operationKey });
    expect(leaseStore.get(dead)).toBeUndefined();
  });

  it.each(["backup.create", "backup.restore"])("leaves the lease of %s alone", async (kind) => {
    await heldHostRoot({ kind });
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: known,
        containerRunning: async () => false,
      }),
    ).rejects.toThrow(/not a host release attempt/);
    expect(leaseStore.get(dead)?.state).toBe("held");
  });

  it("settles a child and its grandchild deepest first, then the root, and releases the lease", async () => {
    const lease = await heldHostRoot({ kind: "release.revert" });
    const agentRoot: ExecutionRef = {
      executor: "ops-agent",
      principal: "api",
      executionId: `job1_${"a".repeat(32)}`,
      operationKey: `opk1_${"b".repeat(32)}`,
      operationFingerprint: "a".repeat(64),
      fingerprint: "b".repeat(64),
      deadlineAt: Date.now() + 26 * 3_600_000,
    };
    const tree = releaseLeaseTree({
      root: { owner: agentRoot, ownerKind: "release.revert", targets: ["api", "web"] },
      step: null,
      attempt: {
        updateId: "c3b53fe4-ec04-4669-af04-3480b1831d83",
        attemptId: "91a43bb4-a933-446f-9e6d-acd436be53cc",
        mode: "revert",
        number: 1,
      },
      childDeadlineAt: agentRoot.deadlineAt - 3_600_000,
    });
    // The parent is stored before its child, so settling in store order would be refused.
    await control
      .openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" })
      .update((leases) => {
        const held = leases.find((entry) => entry.leaseId === dead);
        if (!held) throw new Error("missing");
        held.children.push(
          { ...tree.step, adopted: true, state: "held" },
          { ...tree.helper, adopted: true, state: "held" },
        );
      });
    const settled: string[] = [];
    const settlement = vi.fn((owner: ExecutionRef) => {
      settled.push(owner.operationKey);
      return known(owner);
    });
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement,
        containerRunning: async () => false,
      }),
    ).resolves.toEqual({ tookOver: true, operationKey: lease.owner.operationKey });
    expect(settled).toEqual([
      tree.helper.execution.operationKey,
      tree.step.execution.operationKey,
      lease.owner.operationKey,
    ]);
    expect(leaseStore.get(dead)).toBeUndefined();
  });

  it("throws on a lease store that cannot be read and leaves it as it is", async () => {
    await heldHostRoot();
    const file = join(control.leaseStoreDirectory(infraDir), "leases.json");
    const corrupted = `${readFileSync(file, "utf8").slice(0, 40)}`;
    writeFileSync(file, corrupted, { mode: 0o600 });
    const containerRunning = vi.fn(async () => false);
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: known,
        containerRunning,
      }),
    ).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(corrupted);
    expect(containerRunning).not.toHaveBeenCalled();
  });

  it("refuses to settle a lease record this release cannot read and keeps it", async () => {
    await heldHostRoot();
    const file = join(control.leaseStoreDirectory(infraDir), "leases.json");
    const stored = JSON.parse(readFileSync(file, "utf8")) as {
      leases: Array<Record<string, unknown>>;
    };
    const [record] = stored.leases;
    if (!record) throw new Error("missing");
    // A state a later release wrote, with an id, targets and a deadline still readable.
    record.state = "handed_over";
    const written = `${JSON.stringify(stored, null, 2)}\n`;
    writeFileSync(file, written, { mode: 0o600 });
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: known,
        containerRunning: async () => false,
      }),
    ).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(written);
    expect(leaseStore.get(dead)).toMatchObject({ leaseId: dead });
  });

  it.each([
    ["another command's kind", ["release.apply"], 0],
    ["another deadline", ["release.finish"], 1_000],
  ])(
    "leaves a lease of %s than the attempt that names it recorded, without asking Docker",
    async (_case, ownerKinds, shift) => {
      const lease = await heldHostRoot({ kind: "release.finish" });
      const containerRunning = vi.fn(async () => false);
      await expect(
        takeOverDeadHostAttempt({
          infraDir,
          leaseId: dead,
          launcherContainerId: otherId,
          attemptLease: { ownerKinds, deadlineAt: lease.owner.deadlineAt + shift },
          settlement: known,
          containerRunning,
        }),
      ).rejects.toThrow(
        `The lease ${dead} is held by release.finish ${lease.owner.operationKey}, not by the attempt that names it; it is left as it is.`,
      );
      expect(containerRunning).not.toHaveBeenCalled();
      expect(leaseStore.get(dead)?.state).toBe("held");
    },
  );

  it("takes over a lease that matches the attempt naming it", async () => {
    const lease = await heldHostRoot({ kind: "release.apply" });
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        attemptLease: { ownerKinds: ["release.apply"], deadlineAt: lease.owner.deadlineAt },
        settlement: known,
        containerRunning: async () => false,
      }),
    ).resolves.toEqual({ tookOver: true, operationKey: lease.owner.operationKey });
    expect(leaseStore.get(dead)).toBeUndefined();
  });

  it("ends without a take-over when another command took the lease over meanwhile", async () => {
    const lease = await heldHostRoot({ kind: "release.apply" });
    const takeOver = (containerRunning: (id: string) => Promise<boolean>) =>
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: known,
        containerRunning,
      });
    // A second update finish settles and releases the lease while this one asks Docker.
    await expect(
      takeOver(async () => {
        await expect(takeOver(async () => false)).resolves.toMatchObject({ tookOver: true });
        return false;
      }),
    ).resolves.toEqual({ tookOver: false, operationKey: lease.owner.operationKey });
    expect(leaseStore.get(dead)).toBeUndefined();
  });

  it("keeps the lease when Docker cannot say whether the container runs", async () => {
    await heldHostRoot();
    await expect(
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: dead,
        launcherContainerId: otherId,
        settlement: known,
        containerRunning: async () => {
          throw new Error("Docker cannot say");
        },
      }),
    ).rejects.toThrow("Docker cannot say");
    expect(leaseStore.get(dead)?.state).toBe("held");
  });
});
