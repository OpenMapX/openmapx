import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNoRestoreInProgress,
  RESTORE_IN_PROGRESS_MESSAGE,
  RESTORE_INSTANCE_PLATFORM_FILE,
  RESTORE_INSTANCE_STATE_FILE,
  RESTORE_INSTANCE_STEPS,
  RestoreInProgressError,
  type RestoreInstanceState,
  readRestoreInstanceState,
  restoreInProgressMessage,
  writeRestoreInstanceState,
} from "../restore-instance-state";

// Frozen once released: every later release must read this completed
// progress file through its start guard and let renders and starts pass.
// Never edit the fixture.
const PINNED_FIXTURE_DIGESTS = {
  "restore-instance-state-v1.json":
    "a8b12ce9e26a33f10926fe3aedde8a4b3e412e421ce2e4b5b5e97876631ab269",
} as const;

const rawFixture = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

let infra: string;
const statePath = () => join(infra, RESTORE_INSTANCE_STATE_FILE);
const writeRaw = (text: string | Buffer) => {
  mkdirSync(dirname(statePath()), { recursive: true });
  writeFileSync(statePath(), text);
};

function state(overrides: Partial<RestoreInstanceState> = {}): RestoreInstanceState {
  return {
    version: 1,
    runId: "r1",
    backup: "b1",
    manifestSha256: "a".repeat(64),
    cliRelease: `sha256:${"b".repeat(64)}`,
    startedAt: "2026-12-02T09:00:00.000Z",
    steps: {},
    wrote: [],
    lease: null,
    completedAt: "2026-12-02T10:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  infra = mkdtempSync(join(tmpdir(), "openmapx-restore-instance-"));
});
afterEach(() => {
  rmSync(infra, { recursive: true, force: true });
});

describe("the restore-instance progress file", () => {
  it("keeps its paths, which every later release reads", () => {
    expect(RESTORE_INSTANCE_STATE_FILE).toBe("state/restore-instance.json");
    expect(RESTORE_INSTANCE_PLATFORM_FILE).toBe("state/restore-instance-platform.json");
    expect(RESTORE_INSTANCE_STEPS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("refuses while a restore runs and passes the run that wrote it", () => {
    writeRestoreInstanceState(infra, state({ runId: "r1", completedAt: null }));
    expect(() => assertNoRestoreInProgress(infra)).toThrow(restoreInProgressMessage("b1"));
    expect(() => assertNoRestoreInProgress(infra)).toThrow(RestoreInProgressError);
    expect(() => assertNoRestoreInProgress(infra, { runId: "r1" })).not.toThrow();
    expect(() => assertNoRestoreInProgress(infra, { runId: "r2" })).toThrow(
      restoreInProgressMessage("b1"),
    );
  });

  it("names the backup to resume when the open run's record gives it", () => {
    expect(RESTORE_IN_PROGRESS_MESSAGE).toBe(
      "A restore is in progress; run `openmapx backup restore-instance <name> --resume`, or reset.",
    );
    expect(restoreInProgressMessage("2026-12-01T04-30-00Z")).toBe(
      "A restore is in progress; run `openmapx backup restore-instance 2026-12-01T04-30-00Z --resume`, or reset.",
    );
    writeRestoreInstanceState(infra, state({ backup: "2026-12-01T04-30-00Z", completedAt: null }));
    expect(() => assertNoRestoreInProgress(infra)).toThrow(
      restoreInProgressMessage("2026-12-01T04-30-00Z"),
    );
  });

  it.each([
    ["no backup field", { version: 1, completedAt: null }],
    ["a backup that is no string", { version: 1, completedAt: null, backup: 7 }],
    ["a backup that is no backup name", { version: 1, completedAt: null, backup: "a b; rm -rf" }],
    ["a backup name above the bound", { version: 1, completedAt: null, backup: "a".repeat(4096) }],
  ])("prints the placeholder for %s", (_label, record) => {
    writeRaw(JSON.stringify(record));
    let message = "";
    try {
      assertNoRestoreInProgress(infra);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(RESTORE_IN_PROGRESS_MESSAGE);
  });

  it("passes once completed and when no file exists", () => {
    expect(() => assertNoRestoreInProgress(infra)).not.toThrow();
    expect(readRestoreInstanceState(infra)).toBeNull();
    writeRestoreInstanceState(infra, state({ completedAt: "2026-12-02T10:00:00.000Z" }));
    expect(() => assertNoRestoreInProgress(infra)).not.toThrow();
    expect(() => assertNoRestoreInProgress(infra, { runId: "other" })).not.toThrow();
  });

  it.each([
    ["an unparseable file", "{"],
    ["an empty file", ""],
    ["an array", "[]"],
    ["null", "null"],
    ["a file without completedAt", JSON.stringify({ version: 1, runId: "r1" })],
    ["a file without version", JSON.stringify({ completedAt: "2026-12-02T10:00:00.000Z" })],
    [
      "a version that is no positive integer",
      JSON.stringify({ version: "1", completedAt: "2026-12-02T10:00:00.000Z" }),
    ],
    ["a completedAt that is no time", JSON.stringify({ version: 1, completedAt: 5 })],
    ["an empty completedAt", JSON.stringify({ version: 1, completedAt: "" })],
  ])("fails closed on %s", (_label, text) => {
    writeRaw(text);
    expect(() => assertNoRestoreInProgress(infra)).toThrow(RESTORE_IN_PROGRESS_MESSAGE);
    expect(() => assertNoRestoreInProgress(infra, { runId: "r1" })).toThrow(
      RESTORE_IN_PROGRESS_MESSAGE,
    );
  });

  it("fails closed on a progress file that is a link or has a second link", () => {
    writeRestoreInstanceState(infra, state());
    linkSync(statePath(), join(infra, "state", "second-link"));
    expect(() => assertNoRestoreInProgress(infra)).toThrow(RESTORE_IN_PROGRESS_MESSAGE);
    rmSync(statePath());
    writeFileSync(join(infra, "completed.json"), JSON.stringify(state()));
    symlinkSync(join(infra, "completed.json"), statePath());
    expect(() => assertNoRestoreInProgress(infra)).toThrow(RESTORE_IN_PROGRESS_MESSAGE);
  });

  it("reads only version and completedAt for the guard, ignoring every other field", () => {
    writeRaw(
      JSON.stringify({
        version: 7,
        completedAt: "2027-06-01T00:00:00.000Z",
        runId: 42,
        steps: "not a record",
        somethingNew: { deep: [1, 2, 3] },
      }),
    );
    expect(() => assertNoRestoreInProgress(infra)).not.toThrow();
    // The full reader is this release's own: it refuses what it did not write.
    expect(() => readRestoreInstanceState(infra)).toThrow(RESTORE_INSTANCE_STATE_FILE);
  });

  it("lets every render and start pass the committed completed file", () => {
    // Every later release must read this file.
    for (const [name, digest] of Object.entries(PINNED_FIXTURE_DIGESTS)) {
      expect(
        createHash("sha256")
          .update(rawFixture(name as keyof typeof PINNED_FIXTURE_DIGESTS))
          .digest("hex"),
      ).toBe(digest);
    }
    writeRaw(rawFixture("restore-instance-state-v1.json"));
    expect(() => assertNoRestoreInProgress(infra)).not.toThrow();
  });

  it("reads back a completed file this release wrote", () => {
    writeRestoreInstanceState(infra, state({ completedAt: "2026-12-02T10:47:40.000Z" }));
    expect(readRestoreInstanceState(infra)).toMatchObject({
      version: 1,
      completedAt: "2026-12-02T10:47:40.000Z",
    });
  });

  it("removes a temporary name an interrupted exclusive creation left linked to the file", () => {
    writeRestoreInstanceState(infra, state({ completedAt: null }), { exclusive: true });
    const leftover = join(infra, "state", `.restore-instance.${"c".repeat(32)}.tmp`);
    linkSync(statePath(), leftover);
    // An unrelated file with a similar name stays.
    const unrelated = join(infra, "state", `.restore-instance.${"d".repeat(32)}.tmp`);
    writeFileSync(unrelated, "{}");
    expect(() => assertNoRestoreInProgress(infra, { runId: "r1" })).toThrow(
      RESTORE_IN_PROGRESS_MESSAGE,
    );
    expect(readRestoreInstanceState(infra)?.runId).toBe("r1");
    expect(readdirSync(join(infra, "state")).sort()).toEqual(
      [".restore-instance.dddddddddddddddddddddddddddddddd.tmp", "restore-instance.json"].sort(),
    );
    expect(() => assertNoRestoreInProgress(infra, { runId: "r1" })).not.toThrow();
  });

  it("creates the state directory when it is missing", () => {
    writeRestoreInstanceState(infra, state(), { exclusive: true });
    expect(statSync(join(infra, "state")).mode & 0o777).toBe(0o700);
    rmSync(join(infra, "state"), { recursive: true });
    writeRestoreInstanceState(infra, state());
    expect(readRestoreInstanceState(infra)?.runId).toBe("r1");
  });

  it("creates exclusively", () => {
    writeRestoreInstanceState(infra, state({ runId: "r1" }), { exclusive: true });
    expect(() =>
      writeRestoreInstanceState(infra, state({ runId: "r2" }), { exclusive: true }),
    ).toThrow(RestoreInProgressError);
    expect(readRestoreInstanceState(infra)?.runId).toBe("r1");
    expect(readdirSync(join(infra, "state"))).toEqual(["restore-instance.json"]);
    // A later write of the same run replaces the file.
    writeRestoreInstanceState(infra, state({ runId: "r1", completedAt: null }));
    expect(readRestoreInstanceState(infra)?.completedAt).toBeNull();
  });

  it("writes the file owner-only", () => {
    writeRestoreInstanceState(infra, state(), { exclusive: true });
    expect(statSync(statePath()).mode & 0o777).toBe(0o600);
    writeRestoreInstanceState(infra, state({ completedAt: null }));
    expect(statSync(statePath()).mode & 0o777).toBe(0o600);
  });

  it("round-trips the lease", () => {
    const lease = {
      leaseId: "lease-1",
      operationKey: "op-1",
      launcherContainerId: "f".repeat(64),
    };
    writeRestoreInstanceState(infra, state({ lease, wrote: [".env", "state/instance-id"] }));
    expect(readRestoreInstanceState(infra)).toEqual(
      state({ lease, wrote: [".env", "state/instance-id"] }),
    );
    writeRestoreInstanceState(infra, state({ lease: { ...lease, launcherContainerId: null } }));
    expect(readRestoreInstanceState(infra)?.lease?.launcherContainerId).toBeNull();
    // Before the admission: only the launcher container is known.
    const pending = { leaseId: null, operationKey: null, launcherContainerId: "f".repeat(64) };
    writeRestoreInstanceState(infra, state({ lease: pending }));
    expect(readRestoreInstanceState(infra)?.lease).toEqual(pending);
  });

  it("round-trips step 9's failedChecks", () => {
    const steps = {
      "1": { at: "2026-12-02T09:00:01.000Z" },
      "9": { at: "2026-12-02T10:00:00.000Z", failedChecks: ["service.health:valhalla"] },
    };
    writeRestoreInstanceState(infra, state({ steps }));
    expect(readRestoreInstanceState(infra)?.steps).toEqual(steps);
  });

  it("round-trips step 9's problem and refuses one above its bound", () => {
    const steps = {
      "9": {
        at: "2026-12-02T10:00:00.000Z",
        failedChecks: [],
        problem: "docker compose ps failed",
      },
    };
    writeRestoreInstanceState(infra, state({ steps }));
    expect(readRestoreInstanceState(infra)?.steps).toEqual(steps);
    expect(() =>
      writeRestoreInstanceState(
        infra,
        state({ steps: { "9": { at: "2026-12-02T10:00:00.000Z", problem: "x".repeat(501) } } }),
      ),
    ).toThrow();
  });

  it("ignores unknown fields of a step record", () => {
    writeRaw(
      JSON.stringify({ ...state(), steps: { "2": { at: "2026-12-02T09:00:04.000Z", note: 1 } } }),
    );
    expect(readRestoreInstanceState(infra)?.steps).toEqual({
      "2": { at: "2026-12-02T09:00:04.000Z" },
    });
  });

  it("refuses to write or read a record this release does not write", () => {
    expect(() => writeRestoreInstanceState(infra, state({ backup: "../escape" }))).toThrow(
      /invalid/,
    );
    expect(() => writeRestoreInstanceState(infra, state({ manifestSha256: "sha256:abc" }))).toThrow(
      /invalid/,
    );
    writeRaw(JSON.stringify({ ...state(), version: 2 }));
    expect(() => readRestoreInstanceState(infra)).toThrow(RESTORE_INSTANCE_STATE_FILE);
    writeRaw("{");
    expect(() => readRestoreInstanceState(infra)).toThrow(/not valid JSON/);
  });
});
