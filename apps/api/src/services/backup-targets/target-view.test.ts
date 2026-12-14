import { services } from "@openmapx/core/server";
import { BackupTargetError } from "@openmapx/integration-framework/backup-target";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FakeBackupTarget,
  fakeBackupTarget,
} from "../../__tests__/support/fake-backup-target";

const ME = "11111111-1111-4111-8111-111111111111";
const R1 = "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
const R2 = "age1zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";

const state = vi.hoisted(() => ({
  target: null as unknown as FakeBackupTarget | null,
  targetId: "backup-target-s3",
  inventory: null as Record<string, unknown> | null,
  readInventory: vi.fn(),
  lastCopy: null as unknown,
  targetRuns: [] as unknown[],
}));
vi.mock("./registry", () => ({
  activeBackupTarget: () => (state.target ? { id: state.targetId, provider: state.target } : null),
}));
vi.mock("../backup-status", () => ({
  readBackupInventory: state.readInventory,
}));
vi.mock("../backup-job-reads", () => ({
  readLastCopyRun: async () => state.lastCopy,
}));
vi.mock("./retention", () => ({
  readTargetRuns: async () => state.targetRuns,
}));

const { invalidateTargetListing, rememberLifecycleRule } = await import("./listing");
const { copiedNames, readOffHostStatus, readTargetView, targetCopies } = await import(
  "./target-view"
);

function localCopy(backupId: string) {
  return {
    backupId,
    createdAt: "2026-12-08T04:00:00.000Z",
    manifestDigest: "a".repeat(64),
    manifestWithoutExpirySha256: "d".repeat(64),
    serviceCount: 1,
    volumeCount: 0,
    totalBytes: 24_064,
  };
}

function sidecar(
  name: string,
  createdAt: string,
  options: { expiresAt?: string; purpose?: string; recipients?: string[] } = {},
): services.BackupSidecar {
  const recipients = options.recipients ?? [R1];
  const encrypted = recipients.length > 0;
  return services.buildBackupSidecar({
    instance: ME,
    manifest: {
      name,
      createdAt,
      expiresAt: options.expiresAt ?? "2099-01-01T00:00:00.000Z",
      scope: "instance",
      labels: { "openmapx.purpose": options.purpose ?? "scheduled" },
      release: null,
    },
    manifestSha256: "a".repeat(64),
    manifestWithoutExpirySha256: "d".repeat(64),
    payload: {
      file: services.payloadObjectName(ME, name, encrypted),
      sizeBytes: 24_264,
      sha256: "b".repeat(64),
      encrypted,
      recipients,
    },
  });
}

/** Stores a string under `objectName`, or a sidecar together with its payload of the recorded size. */
function put(value: services.BackupSidecar | string, objectName?: string) {
  const lastModified = "2026-12-01T00:00:00.000Z";
  if (typeof value === "string") {
    state.target?.objects.set(objectName ?? "", {
      bytes: new TextEncoder().encode(value),
      lastModified,
    });
    return;
  }
  state.target?.objects.set(services.sidecarObjectName(ME, value.name), {
    bytes: new TextEncoder().encode(JSON.stringify(value)),
    lastModified,
  });
  state.target?.objects.set(value.payload.file, {
    bytes: new Uint8Array(value.payload.sizeBytes),
    lastModified,
  });
}

beforeEach(() => {
  invalidateTargetListing();
  state.target = fakeBackupTarget({ lifecycleRule: "present" });
  state.target.prefix = () => "openmapx/";
  state.targetId = `backup-target-s3-${Math.random()}`;
  state.inventory = { backups: [], instanceId: ME, retentionDays: 30, recipients: [R1] };
  state.readInventory.mockReset().mockImplementation(async () => {
    if (!state.inventory) throw new Error("The operations agent did not answer");
    return state.inventory;
  });
  state.lastCopy = null;
  state.targetRuns = [];
});

describe("readTargetView", () => {
  it("is null without an enabled target", async () => {
    state.target = null;
    expect(await readTargetView()).toBeNull();
  });

  it("names the target and lists this instance's copies", async () => {
    put(sidecar("b1", "2026-12-08T04:00:00.000Z"));
    const view = await readTargetView();
    expect(view).toMatchObject({ id: state.targetId, label: "Fake target", prefix: "openmapx/" });
    expect(view?.read.state).toBe("listed");
    expect(copiedNames(view, [localCopy("b1")])).toEqual(new Set(["b1"]));
  });

  it("recognizes a shorter local expiry but rejects different content under the same name", async () => {
    const backup = localCopy("b1");
    put(sidecar("b1", backup.createdAt));
    const view = await readTargetView();
    const shortened = {
      ...backup,
      manifestDigest: "e".repeat(64),
      expiresAt: "2026-12-31T04:00:00.000Z",
      labels: { "openmapx.purpose": "scheduled" },
      scope: "instance" as const,
      release: null,
    };
    expect(copiedNames(view, [shortened])).toEqual(new Set(["b1"]));
    expect(
      copiedNames(view, [{ ...shortened, manifestWithoutExpirySha256: "b".repeat(64) }]),
    ).toEqual(new Set());
  });

  it("answers pending while the first listing runs, and from the listing once it ends", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = state.target?.list.bind(state.target);
    if (!state.target || !list) throw new Error("no target");
    state.target.list = async (prefix, signal) => {
      await gate;
      return list(prefix, signal);
    };
    put(sidecar("b1", "2026-12-08T04:00:00.000Z"));
    const pending = await readTargetView({ waitMs: 5 });
    expect(pending?.read).toEqual({ state: "pending" });
    expect(copiedNames(pending, [])).toEqual(new Set());
    release();
    await vi.waitFor(async () => expect((await readTargetView())?.read.state).toBe("listed"));
  });

  it("reports a target that cannot be listed with the reason", async () => {
    state.target?.failing("list", new BackupTargetError("auth", "Access denied"));
    expect((await readTargetView())?.read).toEqual({ state: "failed", error: "Access denied" });
  });
});

describe("targetCopies", () => {
  it("states each copy's purpose, size, encryption and the earlier of its two expiries", async () => {
    put(
      sidecar("b2", "2026-12-08T04:00:00.000Z", {
        recipients: [R1],
        expiresAt: "2026-12-20T04:00:00.000Z",
      }),
    );
    put(sidecar("m1", "2026-12-01T04:00:00.000Z", { purpose: "manual" }));
    const copies = targetCopies(await readTargetView(), { retentionDays: 30 });
    expect(copies).toEqual({
      id: state.targetId,
      label: "Fake target",
      state: "listed",
      error: null,
      copies: [
        {
          name: "b2",
          createdAt: "2026-12-08T04:00:00.000Z",
          expiresAt: "2026-12-20T04:00:00.000Z",
          scope: "instance",
          purpose: "scheduled",
          sizeBytes: 24_264,
          encrypted: true,
        },
        {
          name: "m1",
          createdAt: "2026-12-01T04:00:00.000Z",
          expiresAt: "2026-12-31T04:00:00.000Z",
          scope: "instance",
          purpose: "manual",
          sizeBytes: 24_264,
          encrypted: true,
        },
      ],
    });
  });

  it("is null without a target and lists nothing while the listing failed", async () => {
    expect(targetCopies(null, { retentionDays: 30 })).toBeNull();
    state.target?.failing("list", new Error("timeout"));
    expect(targetCopies(await readTargetView(), null)).toMatchObject({
      state: "failed",
      error: "timeout",
      copies: [],
    });
  });
});

describe("readOffHostStatus", () => {
  it("uses the same host inventory for the target listing even if a later read would fail", async () => {
    put(sidecar("b1", "2026-12-08T04:00:00.000Z"));
    state.readInventory
      .mockResolvedValueOnce(state.inventory)
      .mockRejectedValue(new Error("unavailable"));
    expect(await readOffHostStatus()).toMatchObject({
      encryption: "on",
      target: { state: "listed", copyCount: 1 },
    });
    expect(state.readInventory).toHaveBeenCalledTimes(1);
  });

  it("reports export readiness even without a target", async () => {
    state.target = null;
    expect(await readOffHostStatus()).toEqual({
      newestOffHostCopyAt: null,
      encryption: "on",
      target: null,
    });
    state.inventory = { backups: [], instanceId: ME, retentionDays: 30, recipients: [] };
    expect((await readOffHostStatus()).encryption).toBe("off");
    // A key of a kind this release cannot encrypt to, or a mix of kinds.
    const TAG = "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj";
    const HYBRID = `age1pq1${"q".repeat(1952)}`;
    for (const recipients of [[TAG], [R1, TAG], [R1, HYBRID]]) {
      state.inventory = { backups: [], instanceId: ME, retentionDays: 30, recipients };
      expect((await readOffHostStatus()).encryption).toBe("unsupported");
    }
    state.inventory = { backups: [], instanceId: ME, retentionDays: 30, recipients: [HYBRID] };
    expect((await readOffHostStatus()).encryption).toBe("on");
    state.inventory = { backups: [], instanceId: ME, retentionDays: 30 };
    expect((await readOffHostStatus()).encryption).toBeNull();
    state.inventory = null;
    expect((await readOffHostStatus()).encryption).toBeNull();
  });

  it("does not show a plaintext pair as a location, recent success or replacement for an encrypted copy", async () => {
    put(sidecar("good", "2026-12-08T04:00:00.000Z", { recipients: [R2] }));
    put(sidecar("plain", "2026-12-09T04:00:00.000Z", { recipients: [] }));
    state.lastCopy = {
      jobId: "old-job",
      name: "plain",
      outcome: "succeeded",
      at: "2026-12-09T05:00:00.000Z",
      error: null,
    };
    const view = await readTargetView();
    expect(copiedNames(view, [localCopy("good"), localCopy("plain")])).toEqual(new Set(["good"]));
    expect(targetCopies(view, null)?.copies.map((copy) => copy.name)).toEqual(["good"]);
    expect(await readOffHostStatus()).toMatchObject({
      newestOffHostCopyAt: "2026-12-08T04:00:00.000Z",
      target: {
        copyCount: 1,
        copiesNeedingRemovedKey: { count: 1 },
        unreadable: [{ object: `${ME}.plain.omxbackup.json` }],
        lastCopy: null,
      },
    });
  });

  it("states the newest copy, the expiry rule, removed keys, unreadable sidecars and the last runs", async () => {
    put(sidecar("b3", "2026-12-09T04:00:00.000Z", { recipients: [R1] }));
    put(
      sidecar("b2", "2026-12-08T04:00:00.000Z", {
        recipients: [R2],
        expiresAt: "2026-12-20T04:00:00.000Z",
      }),
    );
    put(sidecar("b1", "2026-12-07T04:00:00.000Z", { recipients: [R2] }));
    // Still opens with a configured key.
    put(sidecar("b0", "2026-12-06T04:00:00.000Z", { recipients: [R1, R2] }));
    put("not json", `${ME}.broken.omxbackup.json`);
    state.lastCopy = {
      jobId: "job-copy",
      name: "b3",
      outcome: "succeeded",
      at: "2026-12-09T05:00:00.000Z",
      error: null,
    };
    state.targetRuns = [
      {
        targetId: state.targetId,
        finishedAt: "2026-12-09T06:00:00.000Z",
        ok: false,
        error: "Access denied",
        lastFailedAt: "2026-12-09T06:00:00.000Z",
      },
      { targetId: "other", finishedAt: "x", ok: true, error: null, lastFailedAt: null },
    ];
    expect(await readOffHostStatus()).toEqual({
      newestOffHostCopyAt: "2026-12-09T04:00:00.000Z",
      encryption: "on",
      target: {
        id: state.targetId,
        label: "Fake target",
        prefix: "openmapx/",
        state: "listed",
        error: null,
        copyCount: 4,
        lifecycleRule: "present",
        refusal: null,
        expiryDays: 31,
        copiesNeedingRemovedKey: { count: 2, until: "2027-01-06T04:00:00.000Z" },
        unreadable: [
          { object: `${ME}.broken.omxbackup.json`, reason: "Backup sidecar is not JSON" },
        ],
        lastCopy: state.lastCopy,
        lastRetention: { at: "2026-12-09T06:00:00.000Z", ok: false, error: "Access denied" },
      },
    });
  });

  it("does not use a historical success as evidence with an unavailable listing", async () => {
    state.inventory = null;
    const run = { jobId: "old-job", name: "plain", at: "2026-12-09T05:00:00.000Z" };
    state.lastCopy = { ...run, outcome: "succeeded", error: null };
    expect((await readOffHostStatus()).target?.lastCopy).toBeNull();
    state.lastCopy = { ...run, outcome: "failed", error: "Access denied" };
    expect((await readOffHostStatus()).target?.lastCopy).toEqual(state.lastCopy);
  });

  it("states why the bucket was refused", async () => {
    assert(state.target);
    rememberLifecycleRule(state.target, "unchecked", "Locked buckets keep deleted backups");
    expect((await readOffHostStatus()).target).toMatchObject({
      lifecycleRule: "unchecked",
      refusal: "Locked buckets keep deleted backups",
    });
  });

  it("keeps the target's name when the listing fails or the retention is unknown", async () => {
    state.target?.failing("list", new Error("timeout"));
    state.inventory = { backups: [], instanceId: ME, retentionDays: null };
    const status = await readOffHostStatus();
    expect(status.newestOffHostCopyAt).toBeNull();
    expect(status.target).toMatchObject({
      label: "Fake target",
      state: "failed",
      error: "timeout",
      copyCount: null,
      expiryDays: null,
      copiesNeedingRemovedKey: null,
      unreadable: [],
    });
  });
});
