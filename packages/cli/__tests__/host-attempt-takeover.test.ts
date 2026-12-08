import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

  it("leaves the lease of another operation alone", async () => {
    await heldHostRoot({ kind: "backup.create" });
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
