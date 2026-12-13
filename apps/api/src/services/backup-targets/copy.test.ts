import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BackupStreamTransportError } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  BackupTargetError,
  BackupTargetNotSetUp,
} from "@openmapx/integration-framework/backup-target";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FakeBackupTarget,
  fakeBackupTarget,
} from "../../__tests__/support/fake-backup-target";
import type { BackupInventory } from "../backup-inventory";
import type { OpenedBackupStream } from "../backup-streams";
import type { JobContext } from "../job-runner";

const fixtureDir = fileURLToPath(
  new URL(
    "../../../../../packages/core/src/services/__tests__/fixtures/portable/",
    import.meta.url,
  ),
);
const manifestBytes = readFileSync(`${fixtureDir}fixture-backup/manifest.json`);
const fixtureManifest = JSON.parse(manifestBytes.toString("utf8"));
// Ciphertext: whatever the API made of these bytes, it could not read a manifest from them.
const encryptedBytes = Buffer.from(
  readFileSync(`${fixtureDir}fixture-backup.omxbackup.age.b64`, "utf8").replace(/\s+/g, ""),
  "base64",
);

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const R1 = `age1${"q".repeat(58)}`;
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
vi.mock("../backup-streams", () => ({
  openBackupStream: async (name: string): Promise<OpenedBackupStream> => {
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
  },
}));

const {
  handleBackupCopyJob,
  INTERRUPTED_BY_DELETION,
  INTERRUPTED_BY_RESTORE,
  INTERRUPTED_BY_UPDATE,
} = await import("./copy");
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
const applyRecipients = (recipients: string[]) => {
  state.recipients = recipients;
};
const agentStreamEndsEarly = (bytes: number) => {
  state.endAfter = bytes;
};
const sidecarWritten = (name: string): services.BackupSidecar =>
  JSON.parse(target().text(`${ID}.${name}.omxbackup.json`));

beforeEach(() => {
  state.target = fakeBackupTarget();
  state.inventory = { instanceId: ID, retentionDays: 30 };
  state.local = ["b1", "b2"];
  state.recipients = [];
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
    applyRecipients([R1]);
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

  it("names a plain payload without .age", async () => {
    state.bytes = new Uint8Array(300).fill(7);
    await handleBackupCopyJob(ctx({ name: "b1" }));
    expect(target().objects.has(`${ID}.b1.omxbackup`)).toBe(true);
    expect(sidecarWritten("b1").payload).toMatchObject({ encrypted: false, recipients: [] });
  });

  it("deletes the payload and fails when fewer bytes arrive", async () => {
    agentStreamEndsEarly(100);
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      `The copy of b1 was incomplete (100 of ${encryptedBytes.byteLength} bytes)`,
    );
    expect(target().calls()).toContain(`delete ${ID}.b1.omxbackup`);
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
    expect(target().calls()).toContain(`delete ${ID}.b1.omxbackup`);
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
      expect(target().calls()).toContain(`delete ${ID}.b1.omxbackup`);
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

  it("ends a stream cut by a restore as interrupted by restore, which does not count", async () => {
    agentStreamEndsEarly(100);
    state.cut = true;
    state.activeJobs = [{ type: "backup.operation.run", payload: { operation: "restore" } }];
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^interrupted by restore$/,
    );
    expect(target().calls()).toContain(`delete ${ID}.b1.omxbackup`);
    expect(interruptedJobError(INTERRUPTED_BY_RESTORE)).toBe(true);
  });

  it("ends a stream cut by the deletion of its backup as interrupted by deletion, which does not count", async () => {
    agentStreamEndsEarly(100);
    state.cut = true;
    state.local = ["b2"];
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(
      /^interrupted by deletion$/,
    );
    expect(interruptedJobError(INTERRUPTED_BY_DELETION)).toBe(true);
    // A delete job that is not a restore does not make the cut a restore's.
    state.local = ["b1", "b2"];
    state.activeJobs = [{ type: "backup.operation.run", payload: { operation: "delete" } }];
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/^other side closed$/);
  });

  it("keeps an upload failure as the copy's own while a restore runs", async () => {
    state.activeJobs = [{ type: "backup.operation.run", payload: { operation: "restore" } }];
    target().failing("put", new Error("Access denied"));
    await expect(handleBackupCopyJob(ctx({ name: "b1" }))).rejects.toThrow(/^Access denied$/);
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

  it("keeps the encrypted pair and prunes after only the local expiry changes", async () => {
    applyRecipients([R1]);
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
    state.inventory = { instanceId: null, retentionDays: 30 };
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
