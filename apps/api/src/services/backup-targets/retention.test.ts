import { services } from "@openmapx/core/server";
import { BackupTargetNotSetUp } from "@openmapx/integration-framework/backup-target";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fakeBackupTarget } from "../../__tests__/support/fake-backup-target";

const stored = vi.hoisted(() => ({
  runs: [] as Array<{ targetId: string; ok: boolean; error: string | null }>,
}));
vi.mock("../../db", () => ({
  db: {
    insert: () => ({
      values: (row: { targetId: string; ok: boolean; error: string | null }) => ({
        onConflictDoUpdate: async () => {
          stored.runs.push({ targetId: row.targetId, ok: row.ok, error: row.error });
        },
      }),
    }),
  },
}));

const periodic = vi.hoisted(() => ({
  registered: [] as Array<{
    name: string;
    intervalMs: number;
    run: (context: { signal: AbortSignal }) => Promise<void>;
  }>,
  target: null as null | { id: string; provider: unknown },
  inventory: { instanceId: null as string | null, retentionDays: 30 as number | null },
  local: [] as Array<{
    backupId: string;
    manifestDigest: string;
    manifestWithoutExpirySha256: string;
  }>,
}));
vi.mock("../scheduler", () => ({
  registerPeriodicTask: (task: (typeof periodic.registered)[number]) => {
    periodic.registered.push(task);
  },
}));
vi.mock("./registry", async (importActual) => ({
  ...(await importActual<typeof import("./registry")>()),
  activeBackupTarget: () => periodic.target,
}));
vi.mock("../backup-status", () => ({
  readBackupInventory: async () => ({ backups: periodic.local, ...periodic.inventory }),
  readBackupSettings: async () => ({ keepOffHost: 1 }),
}));

const { applyTargetRetention, planTargetRetention, registerBackupsTargetRetention } = await import(
  "./retention"
);

const ME = "11111111-1111-4111-8111-111111111111";
const THEM = "22222222-2222-4222-8222-222222222222";
const DAY_MS = 86_400_000;
const BASE = Date.parse("2026-12-01T00:00:00.000Z");
const DAY = (days: number) => new Date(BASE + days * DAY_MS);
const HOURS_BEFORE = (now: Date, hours: number) =>
  new Date(now.getTime() - hours * 3_600_000).toISOString();

const PAYLOAD_SIZE = 24_264;

function sidecar(
  instance: string,
  name: string,
  createdDay: number,
  options: { purpose?: string; expiresDay?: number; encrypted?: boolean } = {},
): services.BackupSidecar {
  const encrypted = options.encrypted ?? true;
  return services.buildBackupSidecar({
    instance,
    manifest: {
      name,
      createdAt: DAY(createdDay).toISOString(),
      expiresAt: DAY(options.expiresDay ?? createdDay + 30).toISOString(),
      scope: "instance",
      labels: { "openmapx.purpose": options.purpose ?? "scheduled" },
      release: null,
    },
    manifestSha256: "a".repeat(64),
    manifestWithoutExpirySha256: "d".repeat(64),
    payload: {
      file: services.payloadObjectName(instance, name, encrypted),
      sizeBytes: PAYLOAD_SIZE,
      sha256: "b".repeat(64),
      encrypted,
      recipients: encrypted ? [`age1${"q".repeat(58)}`] : [],
    },
  });
}

const parsed = (value: services.BackupSidecar): services.SidecarParse => ({
  ok: true,
  sidecar: value,
});
const mine = (name: string, day: number, options?: Parameters<typeof sidecar>[3]) =>
  parsed(sidecar(ME, name, day, options));
const theirs = (name: string, day: number, options?: Parameters<typeof sidecar>[3]) =>
  parsed(sidecar(THEM, name, day, options));
const unreadable = (name: string, expiresAt: string | null): services.SidecarParse => ({
  ok: false,
  reason: "Backup sidecar version 2 is not one this release reads",
  instance: ME,
  name,
  createdAt: null,
  expiresAt,
});

const plan = (input: Partial<Parameters<typeof planTargetRetention>[0]>) =>
  planTargetRetention({
    sidecars: [],
    objects: (input.sidecars ?? []).flatMap((parse) =>
      parse.ok
        ? [
            {
              name: parse.sidecar.payload.file,
              size: parse.sidecar.payload.sizeBytes,
              lastModified: DAY(1).toISOString(),
            },
            {
              name: services.sidecarObjectName(parse.sidecar.instance, parse.sidecar.name),
              size: 100,
              lastModified: DAY(1).toISOString(),
            },
          ]
        : [],
    ),
    uploads: [],
    instanceId: ME,
    retentionDays: 30,
    keepOffHost: 14,
    now: DAY(4),
    ...input,
  });

describe("planTargetRetention", () => {
  it("does not displace a complete encrypted copy with newer plaintext", () => {
    const result = plan({
      sidecars: [mine("good", 1), mine("plain", 2, { encrypted: false })],
      keepOffHost: 1,
    });
    expect(result.deleteSidecars).toEqual([]);
    expect(result.deletePayloads).toEqual([]);
  });

  it("keeps both variants for a plaintext, short or unreadable pair until expiry", () => {
    const sidecars = [
      mine("plain", 1, { encrypted: false }),
      mine("short", 1),
      unreadable("broken", DAY(31).toISOString()),
    ];
    const objects = ["plain", "short", "broken"].flatMap((name) =>
      [".json", "", ".age"].map((suffix) => ({
        name: `${ME}.${name}.omxbackup${suffix}`,
        size: name === "short" && suffix === ".age" ? PAYLOAD_SIZE - 1 : PAYLOAD_SIZE,
        lastModified: DAY(1).toISOString(),
      })),
    );
    expect(plan({ sidecars, objects })).toEqual({
      deleteSidecars: [],
      deletePayloads: [],
      abortUploads: [],
    });
    const expired = plan({ sidecars, objects, now: DAY(32) });
    expect(expired.deleteSidecars).toHaveLength(3);
    expect(expired.deletePayloads).toHaveLength(6);
  });

  it.each([1, 4096, 7680])(
    "keeps the last good copy and both variants for a %i byte replacement",
    (size) => {
      const short = sidecar(ME, "tiny", 2);
      short.payload.sizeBytes = size;
      const good = sidecar(ME, "good", 1);
      const sidecars = [parsed(good), parsed(short)];
      const objects = [good, short].flatMap(({ name, payload }) => [
        {
          name: services.sidecarObjectName(ME, name),
          size: 500,
          lastModified: DAY(2).toISOString(),
        },
        { name: payload.file, size: payload.sizeBytes, lastModified: DAY(2).toISOString() },
      ]);
      objects.push({
        name: services.payloadObjectName(ME, "tiny", false),
        size: 24_064,
        lastModified: DAY(2).toISOString(),
      });
      expect(plan({ sidecars, objects, keepOffHost: 1 })).toEqual({
        deleteSidecars: [],
        deletePayloads: [],
        abortUploads: [],
      });
      expect(plan({ sidecars, objects, now: DAY(34) }).deletePayloads).toHaveLength(3);
    },
  );

  it("never counts a missing or truncated replacement", () => {
    const result = plan({
      sidecars: [mine("good", 1), mine("short", 2), mine("missing", 3)],
      objects: ["good", "short", "missing"].flatMap((name) => [
        {
          name: services.sidecarObjectName(ME, name),
          size: 100,
          lastModified: DAY(1).toISOString(),
        },
        ...(name === "missing"
          ? []
          : [
              {
                name: services.payloadObjectName(ME, name, true),
                size: name === "good" ? PAYLOAD_SIZE : PAYLOAD_SIZE - 1,
                lastModified: DAY(1).toISOString(),
              },
            ]),
      ]),
      keepOffHost: 1,
    });
    expect(result.deleteSidecars).toEqual([]);
    expect(result.deletePayloads).toEqual([]);
  });

  it("expires and counts only this instance's sidecars", () => {
    const result = plan({
      sidecars: [
        mine("s1", 1),
        mine("s2", 2),
        mine("s3", 3),
        theirs("t1", 1),
        theirs("t-old", -40),
      ],
      keepOffHost: 2,
    });
    expect(result.deleteSidecars).toEqual([`${ME}.s1.omxbackup.json`]);
  });

  it("uses the earlier of expiresAt and createdAt plus the current retention", () => {
    const result = plan({
      sidecars: [mine("far", -31, { expiresDay: 400 }), mine("young", -29, { expiresDay: 400 })],
      now: DAY(0),
    });
    expect(result.deleteSidecars).toEqual([`${ME}.far.omxbackup.json`]);
  });

  it("deletes a copy whose own expiry passed even inside the current retention", () => {
    const result = plan({ sidecars: [mine("short", 1, { expiresDay: 3 })], now: DAY(4) });
    expect(result.deleteSidecars).toEqual([`${ME}.short.omxbackup.json`]);
  });

  it("counts only scheduled copies; pre-update and manual copies keep the ceiling only", () => {
    const result = plan({
      sidecars: [
        mine("pre", 1, { purpose: "pre-update" }),
        mine("manual", 1, { purpose: "manual" }),
        mine("ext", 1, { purpose: "pre-extension-update" }),
        mine("old", 2),
        mine("new", 3),
      ],
      keepOffHost: 1,
    });
    expect(result.deleteSidecars).toEqual([`${ME}.old.omxbackup.json`]);
  });

  it("deletes an unreadable own sidecar only after its loosely read expiry", () => {
    const result = plan({
      sidecars: [
        unreadable("past", DAY(3).toISOString()),
        unreadable("future", DAY(5).toISOString()),
        unreadable("unknown", null),
        mine("s1", 1),
      ],
      keepOffHost: 1,
    });
    expect(result.deleteSidecars).toEqual([`${ME}.past.omxbackup.json`]);
  });

  it("deletes a doomed copy's payload after its sidecar, whichever encryption it was listed with", () => {
    const now = DAY(4);
    const at = HOURS_BEFORE(now, 1);
    const result = plan({
      sidecars: [mine("old", -40, { encrypted: true }), unreadable("odd", DAY(1).toISOString())],
      objects: [
        { name: `${ME}.old.omxbackup.json`, size: 1, lastModified: at },
        { name: `${ME}.old.omxbackup.age`, size: 1, lastModified: at },
        { name: `${ME}.odd.omxbackup.json`, size: 1, lastModified: at },
        { name: `${ME}.odd.omxbackup`, size: 1, lastModified: at },
      ],
      now,
    });
    expect(result.deleteSidecars).toEqual([`${ME}.odd.omxbackup.json`, `${ME}.old.omxbackup.json`]);
    expect(result.deletePayloads).toEqual([`${ME}.odd.omxbackup`, `${ME}.old.omxbackup.age`]);
  });

  it("removes redundant plaintext for a complete encrypted pair and both variants at expiry", () => {
    const now = DAY(4);
    const at = HOURS_BEFORE(now, 1);
    const result = plan({
      sidecars: [mine("kept", 3, { encrypted: true }), mine("gone", -40, { encrypted: true })],
      objects: [
        { name: `${ME}.kept.omxbackup.json`, size: 1, lastModified: at },
        { name: `${ME}.kept.omxbackup.age`, size: PAYLOAD_SIZE, lastModified: at },
        { name: `${ME}.kept.omxbackup`, size: 1, lastModified: at },
        { name: `${ME}.gone.omxbackup.json`, size: 1, lastModified: at },
        { name: `${ME}.gone.omxbackup.age`, size: 1, lastModified: at },
        { name: `${ME}.gone.omxbackup`, size: 1, lastModified: at },
      ],
      now,
    });
    expect(result.deleteSidecars).toEqual([`${ME}.gone.omxbackup.json`]);
    expect(result.deletePayloads).toEqual([
      `${ME}.gone.omxbackup`,
      `${ME}.gone.omxbackup.age`,
      `${ME}.kept.omxbackup`,
    ]);
  });

  it("removes own orphan payloads and stale uploads after 24 hours only, never another instance's", () => {
    const now = DAY(4);
    const result = plan({
      objects: [
        { name: `${ME}.young.omxbackup`, size: 1, lastModified: HOURS_BEFORE(now, 23) },
        { name: `${ME}.stale.omxbackup.age`, size: 1, lastModified: HOURS_BEFORE(now, 25) },
        { name: `${ME}.kept.omxbackup`, size: 1, lastModified: HOURS_BEFORE(now, 25) },
        { name: `${ME}.kept.omxbackup.json`, size: 1, lastModified: HOURS_BEFORE(now, 25) },
        { name: `${ME}.notes.txt`, size: 1, lastModified: HOURS_BEFORE(now, 99) },
        { name: `${THEM}.stale.omxbackup`, size: 1, lastModified: HOURS_BEFORE(now, 25) },
      ],
      uploads: [
        { name: `${ME}.a.omxbackup`, uploadId: "u1", initiated: HOURS_BEFORE(now, 23) },
        { name: `${ME}.b.omxbackup`, uploadId: "u2", initiated: HOURS_BEFORE(now, 25) },
        { name: `${THEM}.c.omxbackup`, uploadId: "u3", initiated: HOURS_BEFORE(now, 25) },
      ],
      sidecars: [mine("kept", 3)],
      now,
    });
    expect(result.deleteSidecars).toEqual([]);
    expect(result.deletePayloads).toEqual([`${ME}.stale.omxbackup.age`]);
    expect(result.abortUploads).toEqual([{ name: `${ME}.b.omxbackup`, uploadId: "u2" }]);
  });
});

const store = (target: ReturnType<typeof fakeBackupTarget>, value: services.BackupSidecar) => {
  target.objects.set(services.sidecarObjectName(value.instance, value.name), {
    bytes: new TextEncoder().encode(JSON.stringify(value)),
    lastModified: value.createdAt,
  });
  target.objects.set(value.payload.file, {
    bytes: new Uint8Array(value.payload.sizeBytes),
    lastModified: value.createdAt,
  });
};

describe("applyTargetRetention", () => {
  beforeEach(() => {
    stored.runs = [];
  });

  const input = { instanceId: ME, retentionDays: 30, keepOffHost: 1, now: DAY(4) };

  it("lists only this instance's names, deletes sidecars before payloads and stores the run", async () => {
    const target = fakeBackupTarget();
    store(target, sidecar(ME, "s1", 1));
    store(target, sidecar(ME, "s2", 2));
    store(target, sidecar(THEM, "t1", 1));
    const result = await applyTargetRetention(
      { id: "fake", provider: target },
      input,
      new AbortController().signal,
    );
    expect(result.deleteSidecars).toEqual([`${ME}.s1.omxbackup.json`]);
    expect(target.calls().filter((call) => !call.startsWith("get "))).toEqual([
      "list",
      `delete ${ME}.s1.omxbackup.json`,
      `delete ${ME}.s1.omxbackup.age`,
    ]);
    expect(target.calls()).not.toContain(`get ${THEM}.t1.omxbackup.json`);
    expect([...target.objects.keys()].sort()).toEqual(
      [
        `${ME}.s2.omxbackup.age`,
        `${ME}.s2.omxbackup.json`,
        `${THEM}.t1.omxbackup.age`,
        `${THEM}.t1.omxbackup.json`,
      ].sort(),
    );
    expect(stored.runs).toEqual([{ targetId: "fake", ok: true, error: null }]);
  });

  it("reads a sidecar that names another object as unreadable, and keeps it", async () => {
    const target = fakeBackupTarget();
    const foreign = sidecar(THEM, "s1", -40);
    target.objects.set(`${ME}.s1.omxbackup.json`, {
      bytes: new TextEncoder().encode(JSON.stringify(foreign)),
      lastModified: DAY(-40).toISOString(),
    });
    const result = await applyTargetRetention(
      { id: "fake", provider: target },
      input,
      new AbortController().signal,
    );
    // Its loosely read expiry passed, so it goes, and it never names THEM's payload.
    expect(result.deleteSidecars).toEqual([`${ME}.s1.omxbackup.json`]);
    expect(result.deletePayloads).toEqual([]);
  });

  it("keeps deleting after one delete fails, then stores the failure and throws", async () => {
    const target = fakeBackupTarget();
    store(target, sidecar(ME, "s1", 1));
    store(target, sidecar(ME, "s2", 2));
    store(target, sidecar(ME, "s3", 3));
    target.failing("delete", new Error("Access denied"));
    await expect(
      applyTargetRetention({ id: "fake", provider: target }, input, new AbortController().signal),
    ).rejects.toThrow("Access denied");
    expect(target.calls().filter((call) => call.startsWith("delete "))).toHaveLength(4);
    expect(stored.runs).toEqual([{ targetId: "fake", ok: false, error: "Access denied" }]);
  });

  it("stores a failed listing with its message cut to the column's bound", async () => {
    const target = fakeBackupTarget();
    target.failing("list", new Error("x".repeat(5000)));
    await expect(
      applyTargetRetention({ id: "fake", provider: target }, input, new AbortController().signal),
    ).rejects.toThrow();
    expect(stored.runs[0]?.ok).toBe(false);
    expect(stored.runs[0]?.error).toHaveLength(1024);
  });
});

describe("registerBackupsTargetRetention", () => {
  beforeEach(() => {
    stored.runs = [];
    periodic.registered = [];
    periodic.target = null;
    periodic.inventory = { instanceId: ME, retentionDays: 30 };
    periodic.local = [];
  });

  const registeredRun = () => {
    registerBackupsTargetRetention();
    const [task] = periodic.registered;
    expect(task).toMatchObject({ name: "backups-target-retention", intervalMs: 21_600_000 });
    return (task as (typeof periodic.registered)[number]).run;
  };

  it("does nothing without an enabled target", async () => {
    await registeredRun()({ signal: new AbortController().signal });
    expect(stored.runs).toEqual([]);
  });

  it("applies retention with the agent's naming and stores the run", async () => {
    const target = fakeBackupTarget();
    periodic.target = { id: "fake", provider: target };
    await registeredRun()({ signal: new AbortController().signal });
    expect(target.calls()).toEqual(["list"]);
    expect(stored.runs).toEqual([{ targetId: "fake", ok: true, error: null }]);
  });

  it.each(["local", "remote", "conflicting"] as const)(
    "rejects an inconsistent binding on later retention with %s evidence, but enforces expiry",
    async (evidence) => {
      vi.useFakeTimers({ toFake: ["Date"], now: DAY(4) });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const target = fakeBackupTarget();
      periodic.target = { id: "fake", provider: target };
      const old = sidecar(ME, "good", 1);
      const broken = sidecar(ME, "broken", 2);
      // The provider now reports an agreeing payload and sidecar size, but this
      // sidecar was originally bound to a longer artifact.
      broken.payload.sizeBytes = 12_288;
      if (evidence === "local") Reflect.deleteProperty(broken, "manifestWithoutExpirySha256");
      if (evidence === "conflicting") {
        // A self-consistent remote binding still disagrees with the exact local manifest.
        broken.manifestWithoutExpirySha256 = "e".repeat(64);
        broken.manifestBindingSha256 = services.backupManifestBinding(
          broken,
          broken.manifestWithoutExpirySha256,
        );
      }
      if (evidence !== "remote") {
        periodic.local = [
          {
            backupId: broken.name,
            manifestDigest: broken.manifestSha256,
            manifestWithoutExpirySha256: "d".repeat(64),
          },
        ];
      }
      store(target, old);
      store(target, broken);
      const plain = services.payloadObjectName(ME, broken.name, false);
      target.objects.set(plain, { bytes: new Uint8Array(24_064), lastModified: broken.createdAt });
      const run = registeredRun();
      await run({ signal: new AbortController().signal });
      expect([...target.objects.keys()]).toContain(old.payload.file);
      expect([...target.objects.keys()]).toContain(plain);
      expect(target.objects.size).toBe(5);
      vi.setSystemTime(DAY(34));
      await run({ signal: new AbortController().signal });
      expect(target.objects.size).toBe(0);
    },
  );

  it("expires an unchanged remote pair under the current shorter policy", async () => {
    const target = fakeBackupTarget();
    periodic.target = { id: "fake", provider: target };
    const pair = sidecar(ME, "older", 0);
    store(target, pair);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(DAY(8));
      const run = registeredRun();
      await run({ signal: new AbortController().signal });
      expect(target.objects.size).toBe(2);
      periodic.inventory.retentionDays = 7;
      await run({ signal: new AbortController().signal });
      expect(target.objects.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a target that is not set up alone and stores no run", async () => {
    const refusal = new BackupTargetNotSetUp("Set the bucket");
    const target = { ...fakeBackupTarget(), notSetUp: () => refusal };
    periodic.target = { id: "fake", provider: target };
    await registeredRun()({ signal: new AbortController().signal });
    expect(target.calls()).toEqual([]);
    expect(stored.runs).toEqual([]);

    target.failing("list", refusal);
    const input = { instanceId: ME, retentionDays: 30, keepOffHost: 1, now: DAY(4) };
    await expect(
      applyTargetRetention({ id: "fake", provider: target }, input, new AbortController().signal),
    ).rejects.toBe(refusal);
    expect(stored.runs).toEqual([]);
  });

  it("stores a failed run when the agent states no instance id", async () => {
    const target = fakeBackupTarget();
    periodic.target = { id: "fake", provider: target };
    periodic.inventory = { instanceId: null, retentionDays: 30 };
    await expect(registeredRun()({ signal: new AbortController().signal })).rejects.toThrow(
      /instance id is not known/,
    );
    expect(target.calls()).toEqual([]);
    expect(stored.runs).toEqual([
      {
        targetId: "fake",
        ok: false,
        error: "The instance id is not known yet, so copies on the target cannot be named",
      },
    ]);
  });
});
