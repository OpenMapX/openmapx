import { createHash } from "node:crypto";
import { BackupStreamTransportError } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  BackupTargetError,
  BackupTargetNotSetUp,
} from "@openmapx/integration-framework/backup-target";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  encryptedBytes,
  installBackupAgent,
  manifestBytes,
  BACKUP_RECIPIENT as R1,
} from "../../__tests__/support/fake-backup-agent";
import {
  type FakeBackupTarget,
  fakeBackupTarget,
} from "../../__tests__/support/fake-backup-target";
import type { BackupInventory } from "../backup-inventory";
import type { JobContext } from "../job-runner";

const fixtureManifest = JSON.parse(manifestBytes.toString("utf8"));

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const state = vi.hoisted(() => ({
  target: null as unknown as FakeBackupTarget | null,
  inventory: {} as Partial<BackupInventory>,
  /** The backups the agent's inventory lists. */
  local: [] as string[],
  recipients: [] as string[],
  bytes: new Uint8Array(),
  manifest: null as Buffer | null,
  endAfter: null as number | null,
  opened: 0,
  activeJobs: [] as Array<{ type: string; payload: unknown }>,
  releaseOpen: false,
  releaseLeaseHeld: false,
  runs: [] as Array<{ ok: boolean; error: string | null }>,
  openError: null as Error | null,
  readStatus: null as number | null,
  cut: false,
}));

vi.mock("./registry", async (importActual) => ({
  ...(await importActual<typeof import("./registry")>()),
  activeBackupTarget: () => (state.target ? { id: "fake-target", provider: state.target } : null),
}));
vi.mock("../backup-status", () => ({
  readBackupInventory: async () => ({
    backups: state.local.map((backupId) => ({
      backupId,
      manifestDigest: sha256(manifestBytes),
      manifestWithoutExpirySha256: services.backupManifestWithoutExpirySha256(fixtureManifest),
      createdAt: fixtureManifest.createdAt,
      labels: fixtureManifest.labels,
      scope: fixtureManifest.scope,
      release: fixtureManifest.release.release,
      expiresAt: fixtureManifest.expiresAt,
      foreign: backupId === "foreign",
    })),
    ...state.inventory,
  }),
  readBackupSettings: async () => ({ keepOffHost: 14 }),
}));
vi.mock("../backup-job-reads", () => ({ readActiveJobs: async () => state.activeJobs }));
vi.mock("../release-status", () => ({
  readReleaseStatus: async () => ({
    update: null,
    progress: null,
    open: state.releaseOpen,
    releaseLeaseHeld: state.releaseLeaseHeld,
  }),
}));
vi.mock("../../db", () => ({
  db: {
    insert: () => ({
      values: (row: { ok: boolean; error: string | null }) => ({
        onConflictDoUpdate: async () => {
          state.runs.push({ ok: row.ok, error: row.error });
        },
      }),
    }),
  },
}));
installBackupAgent(async (name) => {
  state.opened += 1;
  if (state.openError) throw state.openError;
  const encrypted = state.recipients.length > 0;
  const bytes = state.bytes;
  return {
    contentLength: bytes.byteLength,
    encrypted,
    recipients: [...state.recipients],
    manifestSha256: sha256(state.manifest ?? manifestBytes),
    manifest: {
      name,
      createdAt: fixtureManifest.createdAt,
      expiresAt: state.manifest
        ? JSON.parse(state.manifest.toString()).expiresAt
        : fixtureManifest.expiresAt,
      scope: fixtureManifest.scope,
      labels: fixtureManifest.labels,
      release: fixtureManifest.release,
    },
    read: async (use) => {
      if (state.readStatus !== null) throw new BackupStreamTransportError(state.readStatus);
      const end = state.endAfter ?? bytes.byteLength;
      return use(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, Math.min(64, end)));
            if (end > 64) controller.enqueue(bytes.slice(64, end));
            if (state.cut) controller.error(new Error("other side closed"));
            else controller.close();
          },
        }),
      );
    },
  };
});

const copyModule = await import("./copy");
const { handleBackupCopyJob, INTERRUPTED_BY_DELETION, INTERRUPTED_BY_UPDATE } = copyModule;
const { interruptedJobError } = await import("../job-interruption");
const { invalidateTargetListing, readTargetListing } = await import("./listing");

function ctx(payload: Record<string, unknown>): JobContext {
  return {
    jobId: "job-1",
    payload,
    signal: new AbortController().signal,
    log: async () => {},
    setProgress: async () => {},
    checkpoint: async () => {},
  };
}

const target = () => state.target as FakeBackupTarget;
const agentStreamEndsEarly = (bytes: number) => {
  state.endAfter = bytes;
};
const sidecarWritten = (name: string): services.BackupSidecar =>
  JSON.parse(target().text(`${ID}.${name}.omxbackup.json`));

beforeEach(({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T00:00:00Z") });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  state.target = fakeBackupTarget();
  state.inventory = { instanceId: ID, retentionDays: 30, recipients: [R1] };
  state.local = ["b1", "b2"];
  state.recipients = [R1];
  state.manifest = null;
  state.bytes = encryptedBytes;
  state.endAfter = null;
  state.opened = 0;
  state.activeJobs = [];
  state.releaseOpen = false;
  state.releaseLeaseHeld = false;
  state.runs = [];
  state.openError = null;
  state.readStatus = null;
  state.cut = false;
  invalidateTargetListing();
});

describe("handleBackupCopyJob", () => {
  it("uploads, writes the sidecar last and takes manifest fields from export.open", async () => {
    const result = await handleBackupCopyJob(ctx({ name: "b1" }));
    expect(result).toEqual({ name: "b1", targetId: "fake-target", uploaded: true, deleted: [] });
    expect(target().calls()).toEqual([
      "check",
      "list",
      `put ${ID}.b1.omxbackup.age`,
      `put ${ID}.b1.omxbackup.json`,
      "list",
      `get ${ID}.b1.omxbackup.json`,
    ]);
    const sidecar = sidecarWritten("b1");
    expect(services.parseBackupSidecarObject(`${ID}.b1.omxbackup.json`, sidecar).ok).toBe(true);
    expect(sidecar.payload).toEqual({
      file: `${ID}.b1.omxbackup.age`,
      sizeBytes: encryptedBytes.byteLength,
      sha256: sha256(encryptedBytes),
      encrypted: true,
      recipients: [R1],
    });
    expect(sidecar.manifestSha256).toBe(sha256(manifestBytes));
    expect(sidecar).toMatchObject({
      instance: ID,
      name: "b1",
      createdAt: fixtureManifest.createdAt,
      expiresAt: fixtureManifest.expiresAt,
      scope: fixtureManifest.scope,
      labels: fixtureManifest.labels,
      release: fixtureManifest.release,
    });
    expect(state.runs).toEqual([{ ok: true, error: null }]);
  });

  it.each(["removed", "short", "unreadable", "changed"] as const)(
    "reports a failed copy if the final listing shows the new pair was %s",
    async (problem) => {
      const provider = target();
      const list = provider.list.bind(provider);
      let reads = 0;
      provider.list = async (...args) => {
        if (++reads === 2) {
          const key = services.payloadObjectName(ID, "b1", true);
          if (problem === "removed") provider.objects.delete(key);
          else if (problem === "short")
            provider.objects.set(key, {
              bytes: encryptedBytes.subarray(0, -1),
              lastModified: fixtureManifest.createdAt,
            });
          else {
            const meta = sidecarWritten("b1");
            meta.manifestBindingSha256 = "b".repeat(64);
            provider.objects.set(services.sidecarObjectName(ID, "b1"), {
              bytes: Buffer.from(problem === "unreadable" ? "?" : JSON.stringify(meta)),
              lastModified: fixtureManifest.createdAt,
            });
          }
        }
        return list(...args);
      };
      const log = vi.fn();
      await expect(handleBackupCopyJob({ ...ctx({ name: "b1" }), log })).rejects.toThrow(
        /confirm|incomplete/i,
      );
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Copied"));
      expect(provider.calls().some((call) => call.startsWith("delete "))).toBe(false);
    },
  );

  it("does not claim a retry succeeded when the sidecar disappeared before retention", async () => {
    await handleBackupCopyJob(ctx({ name: "b1" }));
    const provider = target();
    const list = provider.list.bind(provider);
    let reads = 0;
    provider.list = async (...args) => {
      if (++reads === 2) provider.objects.delete(services.sidecarObjectName(ID, "b1"));
      return list(...args);
    };
    const log = vi.fn();
    await expect(handleBackupCopyJob({ ...ctx({ name: "b1" }), log })).rejects.toThrow(
      /confirm|incomplete/i,
    );
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("already"));
    expect(state.opened).toBe(1);
  });

  it("rejects a plaintext descriptor despite valid inventory before any put or retention", async () => {
    state.recipients = [];
    state.bytes = new Uint8Array(300).fill(7);
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/encrypt/i);
    expect(state.opened).toBe(1);
    expect(target().calls()).toEqual(["check", "list"]);
    expect(state.runs).toEqual([]);
  });

  it.each([{ recipients: [] }, { recipients: undefined }])(
    "blocks even a retry without known host keys (case %#)",
    async ({ recipients }) => {
      await handleBackupCopyJob(ctx({ name: "b1" }));
      const calls = target().calls();
      state.inventory.recipients = recipients;
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/BACKUP_RECIPIENTS/);
      expect(target().calls()).toEqual(calls);
      expect(state.runs).toHaveLength(1);
    },
  );

  it("refuses a matching plaintext pair without pruning either variant", async () => {
    const file = services.payloadObjectName(ID, "b1", false);
    const bytes = Buffer.from("plain");
    const plain = services.buildBackupSidecar({
      instance: ID,
      manifest: { ...fixtureManifest, name: "b1" },
      manifestSha256: sha256(manifestBytes),
      manifestWithoutExpirySha256: services.backupManifestWithoutExpirySha256(fixtureManifest),
      payload: {
        file,
        sizeBytes: bytes.length,
        sha256: sha256(bytes),
        encrypted: false,
        recipients: [],
      },
    });
    const lastModified = fixtureManifest.createdAt;
    target().objects.set(file, { bytes, lastModified });
    target().objects.set(services.sidecarObjectName(ID, "b1"), {
      bytes: Buffer.from(JSON.stringify(plain)),
      lastModified,
    });
    target().objects.set(services.payloadObjectName(ID, "b1", true), {
      bytes: encryptedBytes,
      lastModified,
    });
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/encrypt/i);
    expect(target().calls()).toEqual(["check", "list", `get ${ID}.b1.omxbackup.json`]);
    expect(state.runs).toEqual([]);
  });

  it.each([true, false])(
    "preserves an existing payload without a sidecar (encrypted %s)",
    async (encrypted) => {
      const file = services.payloadObjectName(ID, "b1", encrypted);
      target().objects.set(file, {
        bytes: encryptedBytes,
        lastModified: fixtureManifest.createdAt,
      });
      agentStreamEndsEarly(100);
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/payload/);
      expect(target().calls()).toEqual(["check", "list"]);
      expect(target().objects.get(file)?.bytes).toBe(encryptedBytes);
      expect(state.runs).toEqual([]);
    },
  );

  it("deletes the payload and fails when fewer bytes arrive", async () => {
    agentStreamEndsEarly(100);
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      `The copy of b1 was incomplete (100 of ${encryptedBytes.byteLength} bytes)`,
    );
    expect(target().calls()).toContain(`delete ${ID}.b1.omxbackup.age`);
    expect(target().calls()).not.toContain(`put ${ID}.b1.omxbackup.json`);
    expect(target().objects.size).toBe(0);
  });

  it("fails when the target stores another size", async () => {
    const provider = target();
    const put = provider.put.bind(provider);
    provider.put = async (name, body, size, signal) => {
      const stored = await put(name, body, size, signal);
      return { size: stored.size - 1 };
    };
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/was incomplete/);
    expect(target().calls()).toContain(`delete ${ID}.b1.omxbackup.age`);
    expect(target().calls()).not.toContain(`put ${ID}.b1.omxbackup.json`);
  });

  it("reports an interruption when a host update is open and the stream ends early", async () => {
    agentStreamEndsEarly(100);
    state.releaseOpen = true;
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^interrupted by update$/,
    );
    expect(INTERRUPTED_BY_UPDATE).toBe("interrupted by update");
  });

  it("keeps the transport error when no update is active", async () => {
    target().failing("put", new Error("Connection reset"));
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/^Connection reset$/);
  });

  it("reports an interruption when export.open is refused during an open host update", async () => {
    state.openError = new Error("The backup is claimed by an update");
    state.releaseOpen = true;
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^interrupted by update$/,
    );
    expect(target().calls()).toEqual(["check", "list"]);
  });

  it("treats a refused export as interrupted during host update preparation", async () => {
    state.releaseLeaseHeld = true;
    state.openError = new Error("busy");
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^interrupted by update$/,
    );
    expect(target().calls()).toEqual(["check", "list"]);
  });

  it("keeps the export error when Admin is only checking for updates", async () => {
    state.activeJobs = [{ type: "system.update", payload: { operation: "check" } }];
    state.openError = new Error("Backup export failed");
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^Backup export failed$/,
    );
    expect(target().calls()).toEqual(["check", "list"]);
  });

  it("refuses up front, naming the cause and no key, when the recipients cannot be encrypted to", async () => {
    const TAG = "age1tag1qv5y6u5hhnssv26swkdtleqf9efh38wzuuxrz4nm5rz75re5t9l2xh5gndj";
    const HYBRID = `age1pq1${"q".repeat(1952)}`;
    for (const [recipients, cause] of [
      [
        [R1, TAG],
        /^Backup recipients include a key of a kind this release cannot encrypt to; nothing was copied\./,
      ],
      [
        [R1, HYBRID],
        /^Backup recipients mix post-quantum .* keys, and age encrypts to one kind at a time; nothing was copied\./,
      ],
    ] as const) {
      state.inventory = { instanceId: ID, retentionDays: 30, recipients: [...recipients] };
      const failure = await handleBackupCopyJob(ctx({ name: "b1" })).catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(cause);
      for (const key of recipients) expect((failure as Error).message).not.toContain(key);
    }
    expect(state.opened).toBe(0);
    expect(target().calls()).toEqual([]);
    expect(target().objects.size).toBe(0);
  });

  it("keeps the agent's refusal of export.open when nothing else is active", async () => {
    state.openError = new Error("Backup b1 is corrupt");
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^Backup b1 is corrupt$/,
    );
  });

  describe("during a configuration handoff", () => {
    beforeEach(() => {
      state.activeJobs = [{ type: "platform.apply", payload: {} }];
    });

    it("fails with interrupted by handoff when the stream answers 503", async () => {
      state.readStatus = 503;
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
        /^interrupted by handoff$/,
      );
      expect(target().calls()).not.toContain(`put ${ID}.b1.omxbackup.json`);
    });

    it("fails with interrupted by handoff when the stream is cut", async () => {
      agentStreamEndsEarly(100);
      state.cut = true;
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
        /^interrupted by handoff$/,
      );
      expect(target().calls()).toContain(`delete ${ID}.b1.omxbackup.age`);
    });

    it("fails with interrupted by handoff when the stream ends early", async () => {
      agentStreamEndsEarly(100);
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
        /^interrupted by handoff$/,
      );
    });

    it("keeps an upload failure that is not the stream's", async () => {
      target().failing("put", new Error("Access denied"));
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/^Access denied$/);
    });

    it("keeps another status of the stream route", async () => {
      state.readStatus = 410;
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/status 410/);
    });
  });

  it("keeps the transport error of a stream cut without a handoff, so it counts", async () => {
    agentStreamEndsEarly(100);
    state.cut = true;
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/^other side closed$/);
    state.cut = false;
    state.readStatus = 503;
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/status 503/);
  });

  it("has no restore interruption, since no API job restores a backup", () => {
    expect(copyModule).not.toHaveProperty("INTERRUPTED_BY_RESTORE");
    expect(interruptedJobError("interrupted by restore")).toBe(false);
  });

  it("ends a stream cut by the deletion of its backup as interrupted by deletion, which does not count", async () => {
    agentStreamEndsEarly(100);
    state.cut = true;
    state.local = ["b2"];
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^interrupted by deletion$/,
    );
    expect(interruptedJobError(INTERRUPTED_BY_DELETION)).toBe(true);
    // A delete job of another backup does not make the cut a deletion's.
    state.local = ["b1", "b2"];
    state.activeJobs = [{ type: "backup.operation.run", payload: { operation: "delete" } }];
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/^other side closed$/);
  });

  it("forgets a checked expiry rule once a check fails, and names no refusal for a network error", async () => {
    await handleBackupCopyJob(ctx({ name: "b1" }));
    invalidateTargetListing();
    expect((await readTargetListing())?.lifecycleRule).toBe("present");
    target().failing("check", new BackupTargetError("unavailable", "connect ETIMEDOUT"));
    await expect(handleBackupCopyJob(ctx({ name: "b2" }))).rejects.toThrow(/ETIMEDOUT/);
    invalidateTargetListing();
    expect(await readTargetListing()).toMatchObject({ lifecycleRule: "unchecked", refusal: null });
  });

  it("forgets a checked expiry rule once check refuses the bucket, so the listing stops reporting it", async () => {
    await handleBackupCopyJob(ctx({ name: "b1" }));
    invalidateTargetListing();
    expect((await readTargetListing())?.lifecycleRule).toBe("present");
    target().failing(
      "check",
      new BackupTargetError("unsafe-bucket", "Add the expiry rule shown on the target page"),
    );
    await expect(handleBackupCopyJob(ctx({ name: "b2" }))).rejects.toThrow(/expiry rule/);
    const checkCount = () =>
      target()
        .calls()
        .filter((call) => call === "check").length;
    const checks = checkCount();
    invalidateTargetListing();
    const listing = await readTargetListing();
    expect(listing?.lifecycleRule).toBe("unchecked");
    expect(listing?.refusal).toBe("Add the expiry rule shown on the target page");
    expect(checkCount()).toBe(checks);
  });

  it("refuses a queued copy after a foreign import replaces its source", async () => {
    state.local = ["foreign"];
    await expect(handleBackupCopyJob(ctx({ name: "foreign" }))).rejects.toThrow(/another instance/);
    expect(state.opened).toBe(0);
  });

  it("checks the opened manifest against the classified inventory before upload", async () => {
    state.inventory.backups = [
      {
        backupId: "b1",
        manifestDigest: "a".repeat(64),
        createdAt: fixtureManifest.createdAt,
        serviceCount: 1,
        volumeCount: 1,
        totalBytes: 10,
      },
    ];
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/changed/);
    expect(target().objects.size).toBe(0);
  });

  it("does not claim success if retention removes the copy immediately", async () => {
    vi.setSystemTime(new Date("2027-01-02T00:00:00Z"));
    const log = vi.fn();
    await expect(handleBackupCopyJob({ ...ctx({ name: "b1" }), log })).rejects.toThrow(
      /retention/i,
    );
    expect(target().objects.size).toBe(0);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("Copied"));
  });

  it("keeps the encrypted pair and prunes after only the local expiry changes", async () => {
    await handleBackupCopyJob(ctx({ name: "b1" }));
    const previous = sidecarWritten("b1");
    const expiresAt = "2026-12-25T04:23:00.000Z";
    const rewritten = Buffer.from(
      `${JSON.stringify({ ...fixtureManifest, expiresAt }, null, 2)}\n`,
    );
    const local = {
      backupId: "b1",
      createdAt: fixtureManifest.createdAt,
      expiresAt,
      labels: fixtureManifest.labels,
      scope: fixtureManifest.scope,
      release: fixtureManifest.release.release,
      manifestDigest: sha256(rewritten),
      manifestWithoutExpirySha256: services.backupManifestWithoutExpirySha256(
        JSON.parse(rewritten.toString()),
      ),
      serviceCount: 1,
      volumeCount: 1,
      totalBytes: 10,
    };
    state.manifest = rewritten;
    state.bytes = new Uint8Array(encryptedBytes.length).fill(42);
    state.inventory.backups = [local];
    const before = target().calls().length;
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).resolves.toMatchObject({
      uploaded: false,
    });
    expect(state.opened).toBe(1);
    expect(sidecarWritten("b1")).toEqual(previous);
    expect(
      target()
        .calls()
        .slice(before)
        .filter((call) => /^(put|delete) /.test(call)),
    ).toEqual([]);
    expect(state.runs).toHaveLength(2);
    for (const change of [
      { manifestWithoutExpirySha256: "e".repeat(64) },
      { manifestWithoutExpirySha256: undefined },
      { createdAt: "2026-12-02T04:23:00.000Z" },
      { labels: { "openmapx.purpose": "manual" } },
      { expiresAt: "2027-01-30T04:23:00.000Z" },
    ]) {
      state.inventory.backups = [{ ...local, ...change }];
      await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/different manifest/);
    }
    state.inventory.backups = [local];
    const file = services.sidecarObjectName(ID, "b1");
    for (const change of [
      { manifestSha256: "b".repeat(64) },
      { release: { ...previous.release, manifestDigest: "c".repeat(64) } },
    ]) {
      target().objects.set(file, {
        bytes: new TextEncoder().encode(JSON.stringify({ ...previous, ...change })),
        lastModified: previous.createdAt,
      });
      await expect
        .soft(handleBackupCopyJob(ctx({ name: "b1" })))
        .rejects.toThrow(/different manifest/);
    }
    target().objects.set(file, {
      bytes: new TextEncoder().encode(
        JSON.stringify({ ...previous, manifestBindingSha256: undefined }),
      ),
      lastModified: previous.createdAt,
    });
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /Cannot verify the sidecar/,
    );
    expect(state.runs).toHaveLength(2);
  });

  it("refuses a name collision and an incomplete pair without pruning", async () => {
    await handleBackupCopyJob(ctx({ name: "b1" }));
    expect((await handleBackupCopyJob(ctx({ name: "b1" }))).uploaded).toBe(false);
    const sidecar = sidecarWritten("b1");
    const object = target().objects.get(services.sidecarObjectName(ID, "b1"));
    if (!object) throw new Error("Missing test sidecar");
    object.bytes = new TextEncoder().encode(
      JSON.stringify({ ...sidecar, manifestSha256: "b".repeat(64) }),
    );
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/different manifest/);
    target().objects.delete(sidecar.payload.file);
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/payload/);
    expect(state.runs).toHaveLength(2);
  });

  it("refuses unreadable sidecars and ignores other instances", async () => {
    target().objects.set(`${OTHER}.b1.omxbackup.json`, {
      bytes: new TextEncoder().encode("{}"),
      lastModified: new Date().toISOString(),
    });
    target().objects.set(`${ID}.b2.omxbackup.json`, {
      bytes: new TextEncoder().encode("not json"),
      lastModified: new Date().toISOString(),
    });
    await expect(handleBackupCopyJob(ctx({ name: "b2" }))).rejects.toThrow(/sidecar/);
    expect(state.opened).toBe(0);
    expect((await handleBackupCopyJob(ctx({ name: "b1" }))).uploaded).toBe(true);
    expect(target().objects.has(`${OTHER}.b1.omxbackup.json`)).toBe(true);
  });

  it("refuses with the target's message, touching nothing, while the target is not set up", async () => {
    const refusal = new BackupTargetNotSetUp("Set the access key ID");
    state.target = { ...target(), notSetUp: () => refusal };
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toBe(refusal);
    expect(state.opened).toBe(0);
    expect(target().calls()).toEqual([]);
  });

  it("stops before streaming when check refuses", async () => {
    target().failing("check", new Error("Add the expiry rule shown on the target page"));
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/expiry rule/);
    expect(state.opened).toBe(0);
    expect(target().calls()).toEqual(["check"]);
  });

  it("refuses with a clear error when the agent states no instance id", async () => {
    state.inventory = { instanceId: null, retentionDays: 30, recipients: [R1] };
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      "The instance id is not known yet, so copies on the target cannot be named",
    );
    expect(target().calls()).toEqual([]);
  });

  it("refuses without an enabled target and with an invalid name", async () => {
    await expect(handleBackupCopyJob(ctx({ name: "../b1" }))).rejects.toThrow(
      /Invalid backup name/,
    );
    state.target = null;
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      "No backup target is enabled",
    );
  });

  it("expires older copies after the upload", async () => {
    target().objects.set(`${ID}.old.omxbackup.json`, {
      bytes: new TextEncoder().encode(
        JSON.stringify({
          format: "openmapx-backup-copy",
          version: 9,
          expiresAt: "2020-01-01T00:00:00.000Z",
        }),
      ),
      lastModified: "2020-01-01T00:00:00.000Z",
    });
    const result = await handleBackupCopyJob(ctx({ name: "b1" }));
    expect(result.deleted).toEqual([`${ID}.old.omxbackup.json`]);
  });
});
