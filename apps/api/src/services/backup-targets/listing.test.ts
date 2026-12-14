import { services } from "@openmapx/core/server";
import { BackupTargetError } from "@openmapx/integration-framework/backup-target";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FakeBackupTarget,
  fakeBackupTarget,
} from "../../__tests__/support/fake-backup-target";

const state = vi.hoisted(() => ({
  target: null as unknown as FakeBackupTarget | null,
  instanceId: null as string | null,
  targetId: "fake-target",
}));
vi.mock("./registry", () => ({
  activeBackupTarget: () => (state.target ? { id: state.targetId, provider: state.target } : null),
}));
vi.mock("../backup-status", () => ({
  readBackupInventory: async () => ({
    backups: [],
    instanceId: state.instanceId,
    retentionDays: 30,
  }),
}));

const {
  invalidateTargetListing,
  lastTargetListing,
  readTargetListing,
  rememberCheckFailure,
  rememberLifecycleRule,
  TARGET_SIDECAR_MAX_BYTES,
} = await import("./listing");

const PAYLOAD = "a".repeat(24_264);
const ME = "11111111-1111-4111-8111-111111111111";
const THEM = "22222222-2222-4222-8222-222222222222";

function sidecar(
  instance: string,
  name: string,
  createdAt: string,
  encrypted = true,
): services.BackupSidecar {
  return services.buildBackupSidecar({
    instance,
    manifest: {
      name,
      createdAt,
      expiresAt: "2027-01-30T00:00:00.000Z",
      scope: "instance",
      labels: { "openmapx.purpose": "scheduled" },
      release: null,
    },
    manifestSha256: "a".repeat(64),
    manifestWithoutExpirySha256: "d".repeat(64),
    payload: {
      file: services.payloadObjectName(instance, name, encrypted),
      sizeBytes: PAYLOAD.length,
      sha256: "b".repeat(64),
      encrypted,
      recipients: encrypted ? [`age1${"q".repeat(58)}`] : [],
    },
  });
}

const put = (name: string, text: string) =>
  state.target?.objects.set(name, {
    bytes: new TextEncoder().encode(text),
    lastModified: "2026-12-01T00:00:00.000Z",
  });

beforeEach(() => {
  invalidateTargetListing();
  state.target = fakeBackupTarget({ lifecycleRule: "present" });
  state.instanceId = ME;
  state.targetId = "fake-target";
});

describe("readTargetListing", () => {
  it("is null without an enabled target", async () => {
    state.target = null;
    expect(await readTargetListing()).toBeNull();
  });

  it("flags a matching plaintext pair without counting it", async () => {
    const plain = sidecar(ME, "plain", "2026-12-01T04:00:00.000Z", false);
    put(`${ME}.plain.omxbackup.json`, JSON.stringify(plain));
    put(plain.payload.file, PAYLOAD);
    expect(await readTargetListing()).toMatchObject({
      sidecars: [],
      unreadable: [
        { object: `${ME}.plain.omxbackup.json`, reason: expect.stringMatching(/encrypt/i) },
      ],
    });
  });

  it("records unverified payloads even without sidecars for privacy disclosure", async () => {
    const good = sidecar(ME, "good", "2026-12-01T04:00:00.000Z");
    put(`${ME}.good.omxbackup.json`, JSON.stringify(good));
    put(good.payload.file, PAYLOAD);
    expect((await readTargetListing())?.hasUnverifiedPayload).toBe(false);
    put(`${ME}.legacy.omxbackup`, "p");
    expect((await readTargetListing({ maxAgeMs: 0 }))?.hasUnverifiedPayload).toBe(true);
  });

  it.each([0, 1, 1024, 4096, 7680])(
    "rejects a matching encrypted size of only %i bytes",
    async (length) => {
      const empty = sidecar(ME, "empty", "2026-12-01T04:00:00.000Z");
      empty.payload.sizeBytes = length;
      put(`${ME}.empty.omxbackup.json`, JSON.stringify(empty));
      put(empty.payload.file, "x".repeat(length));
      expect((await readTargetListing())?.sidecars).toEqual([]);
    },
  );

  it("uses the local digest only for the same manifest when identifying a stored copy", async () => {
    const remote = sidecar(ME, "b1", "2026-12-01T04:00:00.000Z");
    put(services.sidecarObjectName(ME, remote.name), JSON.stringify(remote));
    put(remote.payload.file, PAYLOAD);
    const read = (manifestDigest: string) =>
      readTargetListing({
        maxAgeMs: 0,
        inventory: {
          instanceId: ME,
          retentionDays: 30,
          backups: [
            {
              backupId: remote.name,
              createdAt: remote.createdAt,
              serviceCount: 1,
              volumeCount: 0,
              totalBytes: 24064,
              manifestDigest,
              manifestWithoutExpirySha256: "f".repeat(64),
            },
          ],
        },
      });
    expect((await read(remote.manifestSha256))?.sidecars).toEqual([]);
    expect((await read("c".repeat(64)))?.sidecars).toEqual([remote]);
  });

  it("reports incomplete pairs without listing them as available", async () => {
    for (const name of ["missing", "short"])
      put(
        services.sidecarObjectName(ME, name),
        JSON.stringify(sidecar(ME, name, "2026-12-01T04:00:00.000Z")),
      );
    put(services.payloadObjectName(ME, "short", true), "");
    const listing = await readTargetListing();
    expect(listing?.sidecars).toEqual([]);
    expect(listing?.unreadable.map((entry) => entry.reason)).toEqual([
      expect.stringMatching(/payload/),
      expect.stringMatching(/payload/),
    ]);
  });

  it("lists this instance's sidecars newest first and the unreadable ones with their reasons", async () => {
    put(`${ME}.a.omxbackup.json`, JSON.stringify(sidecar(ME, "a", "2026-12-01T04:00:00.000Z")));
    put(`${ME}.b.omxbackup.json`, JSON.stringify(sidecar(ME, "b", "2026-12-02T04:00:00.000Z")));
    put(`${ME}.c.omxbackup.json`, "not json");
    put(`${ME}.d.omxbackup.json`, JSON.stringify(sidecar(THEM, "d", "2026-12-02T04:00:00.000Z")));
    put(`${ME}.e.omxbackup.json`, "x".repeat(TARGET_SIDECAR_MAX_BYTES + 1));
    put(`${ME}.a.omxbackup.age`, PAYLOAD);
    put(`${ME}.b.omxbackup.age`, PAYLOAD);
    put(`${THEM}.f.omxbackup.json`, JSON.stringify(sidecar(THEM, "f", "2026-12-02T04:00:00.000Z")));
    const listing = await readTargetListing();
    expect(listing?.targetId).toBe("fake-target");
    expect(listing?.sidecars.map((entry) => entry.name)).toEqual(["b", "a"]);
    expect(listing?.unreadable).toEqual([
      { object: `${ME}.c.omxbackup.json`, reason: "Backup sidecar is not JSON" },
      { object: `${ME}.d.omxbackup.json`, reason: "Backup sidecar does not belong to its object" },
      {
        object: `${ME}.e.omxbackup.json`,
        reason: "Backup sidecar is larger than a sidecar can be",
      },
    ]);
    // Neither the payload nor the oversized sidecar is read, nor a neighbour's object.
    expect(state.target?.calls().filter((call) => call.startsWith("get "))).toEqual([
      `get ${ME}.a.omxbackup.json`,
      `get ${ME}.b.omxbackup.json`,
      `get ${ME}.c.omxbackup.json`,
      `get ${ME}.d.omxbackup.json`,
    ]);
  });

  it("answers from its cache for ten minutes and lists afresh after an invalidation", async () => {
    await readTargetListing();
    await readTargetListing();
    expect(state.target?.calls().filter((call) => call === "list")).toHaveLength(1);
    invalidateTargetListing();
    await readTargetListing();
    expect(state.target?.calls().filter((call) => call === "list")).toHaveLength(2);
    await readTargetListing({ maxAgeMs: 0 });
    expect(state.target?.calls().filter((call) => call === "list")).toHaveLength(3);
  });

  it("checks the expiry rule once when nothing checked it", async () => {
    expect((await readTargetListing())?.lifecycleRule).toBe("present");
    invalidateTargetListing();
    await readTargetListing();
    expect(state.target?.calls().filter((call) => call === "check")).toHaveLength(1);
  });

  const checks = () => state.target?.calls().filter((call) => call === "check").length;

  it("reports a refused bucket as unchecked and otherwise what the last check said", async () => {
    state.target?.failing("check", new BackupTargetError("unsafe-bucket", "unsafe"));
    expect((await readTargetListing())?.lifecycleRule).toBe("unchecked");
    // The refusal is remembered: the next listing does not probe the bucket again.
    invalidateTargetListing();
    expect((await readTargetListing())?.lifecycleRule).toBe("unchecked");
    expect(checks()).toBe(1);
    if (state.target) rememberLifecycleRule(state.target, "present");
    invalidateTargetListing();
    expect((await readTargetListing())?.lifecycleRule).toBe("present");
  });

  it("keeps why the last check refused the bucket until a check passes", async () => {
    const target = state.target;
    assert(target);
    target.failing(
      "check",
      new BackupTargetError("unsafe-bucket", "Locked buckets keep deleted backups"),
    );
    expect((await readTargetListing())?.refusal).toBe("Locked buckets keep deleted backups");
    rememberLifecycleRule(target, "unchecked");
    invalidateTargetListing();
    expect((await readTargetListing())?.refusal).toBeNull();
    rememberCheckFailure(target, new BackupTargetError("unsafe-bucket", "x".repeat(2000)));
    invalidateTargetListing();
    expect((await readTargetListing())?.refusal).toHaveLength(512);
  });

  it.each([
    ["an unreachable target", new BackupTargetError("unavailable", "connect ETIMEDOUT")],
    ["refused credentials", new BackupTargetError("auth", "Access denied")],
    ["any other error", new Error("socket hang up")],
  ])(
    "does not call %s a refused bucket, and checks again at the next listing",
    async (_l, error) => {
      state.target?.failing("check", error);
      const listing = await readTargetListing();
      expect(listing).toMatchObject({ lifecycleRule: "unchecked", refusal: null });
      invalidateTargetListing();
      await readTargetListing();
      expect(checks()).toBe(2);
    },
  );

  it("forgets a transient check failure that follows a refusal", async () => {
    const target = state.target;
    assert(target);
    rememberCheckFailure(target, new BackupTargetError("unsafe-bucket", "Locked"));
    rememberCheckFailure(target, new BackupTargetError("unavailable", "timeout"));
    expect((await readTargetListing())?.refusal).toBeNull();
  });

  it("forgets what the check said once the target's settings change", async () => {
    state.target?.failing("check", new BackupTargetError("unsafe-bucket", "Locked"));
    expect((await readTargetListing())?.refusal).toBe("Locked");
    // Saved settings set the integration up again, which registers a new provider.
    state.target = fakeBackupTarget({ lifecycleRule: "present" });
    expect(await readTargetListing()).toMatchObject({ lifecycleRule: "present", refusal: null });
  });

  it("only discloses a current listing of this provider and instance without a public read", async () => {
    const target = state.target;
    assert(target);
    expect(lastTargetListing(ME)).toBeNull();
    const listing = await readTargetListing();
    expect(lastTargetListing(ME)).toBe(listing);
    expect(lastTargetListing(THEM)).toBeNull();
    invalidateTargetListing();
    expect(lastTargetListing(ME)).toBeNull();
    expect(target.calls().filter((call) => call === "list")).toHaveLength(1);
    await readTargetListing();
    state.target = fakeBackupTarget({ lifecycleRule: "present" });
    expect(lastTargetListing(ME)).toBeNull();
  });

  it("keeps an overtaken listing out of the privacy page", async () => {
    const target = state.target;
    assert(target);
    const list = target.list.bind(target);
    target.list = async (...args) => {
      const result = await list(...args);
      invalidateTargetListing();
      return result;
    };
    await readTargetListing();
    expect(lastTargetListing(ME)).toBeNull();
  });

  it("stops disclosing encryption after expiry or a failed refresh", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const target = state.target;
    assert(target);
    await readTargetListing();
    vi.setSystemTime(Date.now() + 600_001);
    expect(lastTargetListing(ME)).toBeNull();
    await readTargetListing();
    target.failing("list", new Error("unavailable"));
    await expect(readTargetListing({ maxAgeMs: 0 })).rejects.toThrow("unavailable");
    expect(lastTargetListing(ME)).toBeNull();
  });

  it("refuses while the instance id is not known", async () => {
    state.instanceId = null;
    await expect(readTargetListing()).rejects.toThrow(/instance id is not known/);
  });
});
