import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTENTION_DETAIL_MAX_LENGTH,
  ATTENTION_TITLE_MAX_LENGTH,
  type AttentionInput,
  AUDIT_ACTION_NAMES,
  attentionInputSchema,
} from "@openmapx/core/api-contracts";
import { attentionUpsertStatement } from "@openmapx/core/attention";
import {
  appendErasureCompleted,
  appendErasureRequest,
  initializeErasureJournal,
} from "@openmapx/core/erasure-journal";
import { failRestoredJobsSql } from "@openmapx/core/jobs";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pinnedRestoreReplayColumns,
  unpinnedColumns,
} from "../../core/src/jobs/__tests__/restore-replay-columns";
import { withHostTargets } from "../src/lib/host-effect";
import {
  backupRestoredInput,
  eraseRestoredUserScript,
  finalRestoreTransactionScript,
  insertReplayMarkerScript,
  liveRestoreRecord,
  liveRestoreRecordScript,
  parseLiveRestoreRecord,
  psqlMetaArgument,
  RESTORE_REPLAY_MARKER_QUERY,
  RESTORED_USERS_QUERY,
  replayAndClose,
  replayErasuresCommand,
} from "../src/lib/restore-replay";

vi.mock("execa", () => ({ execa: vi.fn() }));
vi.mock("../src/lib/host-effect", () => ({
  withHostTargets: vi.fn((_input: unknown, run: () => Promise<unknown>) => run()),
}));

const ISO = "2026-12-10T06:30:00.123456Z";
const T = "2026-12-09T03:00:00.000Z";
const ACTION = { label: "Open Backups", href: "/admin/system/backups" };

function sampleInput(overrides: Partial<AttentionInput> = {}): AttentionInput {
  return {
    key: "backup-restored",
    severity: "info",
    source: "backups",
    title: "Restored from backup b1",
    detail: "Backup taken earlier.",
    action: ACTION,
    clearance: "acknowledge",
    occurrenceRef: ISO,
    ...overrides,
  };
}

/** The script with every `\bind` argument list taken out. */
function sqlTextOf(script: string): string {
  return script
    .split("\n")
    .map((line) => {
      const bind = line.indexOf(" \\bind ");
      return bind >= 0 ? line.slice(0, bind) : line;
    })
    .join("\n");
}

/** Every `\bind` argument as written, in order. */
function bindArgumentsOf(script: string): string[] {
  return script
    .split("\n")
    .filter((line) => line.includes(" \\bind "))
    .flatMap((line) => {
      const args = line.slice(line.indexOf(" \\bind ") + 7, line.lastIndexOf(" \\g"));
      return args.match(/'(?:[^']|'')*'/g) ?? [];
    });
}

describe("psqlMetaArgument", () => {
  it("quotes a value psql reads back unchanged", () => {
    expect(psqlMetaArgument("it's")).toBe("'it''s'");
    expect(psqlMetaArgument("a\\b")).toBe("'a\\\\b'");
    expect(psqlMetaArgument(":var `cmd`")).toBe("':var `cmd`'");
    expect(psqlMetaArgument("")).toBe("''");
  });

  it("refuses a newline in a psql argument", () => {
    expect(() => psqlMetaArgument("a\nb")).toThrow();
    expect(() => psqlMetaArgument("a\0b")).toThrow();
  });
});

describe("restore replay scripts", () => {
  const sample = {
    restoredAtIso: ISO,
    audit: { backup: "b1", createdAt: T },
    attention: attentionUpsertStatement(sampleInput()),
  };

  it("sets the marker with the backup as a bind argument and replaces an older one", () => {
    const script = insertReplayMarkerScript("it's \\ b1");
    expect(sqlTextOf(script)).toContain("INSERT INTO restore_replay_pending");
    expect(sqlTextOf(script)).toContain("ON CONFLICT (id) DO UPDATE");
    expect(sqlTextOf(script)).not.toContain("it''s");
    expect(bindArgumentsOf(script)).toEqual([psqlMetaArgument("it's \\ b1")]);
  });

  it("passes every value as a quoted \\bind argument and none in SQL text", () => {
    const attention = attentionUpsertStatement(
      sampleInput({ detail: "demo-ext 1.0.0 → not installed; it's" }),
    );
    const script = finalRestoreTransactionScript({
      restoredAtIso: ISO,
      audit: { backup: "b1", createdAt: T },
      attention,
    });
    expect(script).toContain("\\bind");
    expect(sqlTextOf(script)).not.toContain("demo-ext 1.0.0");
    expect(sqlTextOf(script)).not.toContain(ISO);
    expect(sqlTextOf(script)).not.toContain(T);
    expect(bindArgumentsOf(script)).toContain(
      psqlMetaArgument("demo-ext 1.0.0 → not installed; it's"),
    );
  });

  it("deletes the marker it read first, then audits and raises the item, in one transaction", () => {
    const script = finalRestoreTransactionScript(sample);
    const lines = script.trimEnd().split("\n");
    expect(lines[0]).toBe("BEGIN;");
    expect(lines.at(-1)).toBe("COMMIT;");
    expect(lines[1]).toMatch(/^DELETE FROM restore_replay_pending WHERE id = 1 AND restored_at = /);
    expect(script.indexOf("\\if :one")).toBeLessThan(script.indexOf("INSERT INTO admin_audit_log"));
    expect(script).toContain(sample.attention.text);
    expect(bindArgumentsOf(script)).toEqual([
      psqlMetaArgument(ISO),
      psqlMetaArgument("b1"),
      psqlMetaArgument(T),
      psqlMetaArgument(ISO),
      ...sample.attention.values.map((value) => psqlMetaArgument(value ?? "")),
    ]);
    expect(sample.attention.values).toHaveLength(8);
  });

  it("binds an absent value as '' and the action as JSON text", () => {
    const attention = attentionUpsertStatement(
      attentionInputSchema.parse(sampleInput({ detail: undefined })),
    );
    const args = bindArgumentsOf(
      finalRestoreTransactionScript({
        restoredAtIso: ISO,
        audit: { backup: "b1", createdAt: null },
        attention,
      }),
    );
    expect(args).toContain(psqlMetaArgument(""));
    expect(args).toContain(psqlMetaArgument(JSON.stringify(ACTION)));
  });

  it("touches only the pinned columns, including those attentionUpsertStatement writes", () => {
    for (const text of [
      failRestoredJobsSql(),
      insertReplayMarkerScript("b1"),
      finalRestoreTransactionScript(sample),
      attentionUpsertStatement(sampleInput()).text,
      RESTORE_REPLAY_MARKER_QUERY,
      RESTORED_USERS_QUERY,
      eraseRestoredUserScript("user-1"),
    ])
      expect(unpinnedColumns(text)).toEqual([]);
    const without = (column: string) =>
      pinnedRestoreReplayColumns().filter((entry) => entry !== column);
    expect(
      unpinnedColumns(
        attentionUpsertStatement(sampleInput()).text,
        without("attention_item.raised_at"),
      ),
    ).toContain("attention_item.raised_at");
    expect(
      unpinnedColumns(finalRestoreTransactionScript(sample), without("admin_audit_log.details")),
    ).toEqual(["?.details"]);
    expect(
      unpinnedColumns(
        insertReplayMarkerScript("b1"),
        without("restore_replay_pending.restored_at"),
      ),
    ).not.toEqual([]);
  });

  it("keeps backup.restored in the audit action list", () => {
    expect(AUDIT_ACTION_NAMES).toContain("backup.restored");
  });
});

describe("the live restore record", () => {
  it("reads the tables only where they exist and binds the backup name", () => {
    const script = liveRestoreRecordScript("b1'x");
    expect(script).toContain("to_regclass('public.restore_replay_pending')");
    expect(script).toContain("to_regclass('public.admin_audit_log')");
    expect(script.indexOf("\\if :has_marker")).toBeLessThan(
      script.indexOf("FROM restore_replay_pending"),
    );
    expect(script.indexOf("\\if :has_audit")).toBeLessThan(script.indexOf("FROM admin_audit_log"));
    expect(sqlTextOf(script)).not.toContain("b1'x");
    expect(bindArgumentsOf(script)).toEqual(["'b1''x'"]);
  });

  it("parses the marker and the audit count, and nothing for a database without the tables", () => {
    expect(parseLiveRestoreRecord("")).toEqual({ marker: null, recorded: false });
    expect(parseLiveRestoreRecord(`marker {"backup" : "b1"}\nrestored 0\n`)).toEqual({
      marker: "b1",
      recorded: false,
    });
    expect(parseLiveRestoreRecord("restored 2\n")).toEqual({ marker: null, recorded: true });
    expect(() => parseLiveRestoreRecord("marker {}\n")).toThrow("invalid data");
    expect(() => parseLiveRestoreRecord("something else\n")).toThrow("invalid data");
  });

  it("runs the script as the API's role with unaligned output", async () => {
    vi.mocked(execa).mockImplementation((() =>
      Promise.resolve({ exitCode: 0, stdout: "restored 1\n", stderr: "" })) as never);
    await expect(
      liveRestoreRecord({ composeArgs: ["compose"], cwd: "/" }, "postgis", "openmapx", "b1"),
    ).resolves.toEqual({ marker: null, recorded: true });
    const [, args, options] = vi.mocked(execa).mock.calls.at(-1) as unknown as [
      string,
      string[],
      { input?: string },
    ];
    expect(args).toEqual(
      expect.arrayContaining(["psql", "-At", "-U", "openmapx_api", "-d", "openmapx"]),
    );
    expect(options.input).toBe(liveRestoreRecordScript("b1"));
  });
});

describe("backupRestoredInput", () => {
  it("names the backup, when it was taken and restored, and links to Backups", () => {
    expect(
      backupRestoredInput({ backup: "b1", restoredAtIso: ISO, createdAt: T, extensionDrift: [] }),
    ).toEqual({
      key: "backup-restored",
      code: "backup-restored",
      params: { backup: "b1" },
      severity: "info",
      source: "backups",
      clearance: "acknowledge",
      occurrenceRef: ISO,
      title: "Restored from backup b1",
      detail: `Backup taken ${T}, restored ${ISO}. Every change after that is gone.`,
      action: ACTION,
    });
  });

  it("says when the backup's time is unknown and lists the extension differences", () => {
    const input = backupRestoredInput({
      backup: "b1",
      restoredAtIso: ISO,
      createdAt: null,
      extensionDrift: ["demo-ext 1.0.0 → not installed", "other\n2.0 → 2.1"],
    });
    expect(input.detail).toBe(
      `Backup taken at an unknown time, restored ${ISO}. Every change after that is gone. Extensions that differ from the backup: demo-ext 1.0.0 → not installed; other 2.0 → 2.1.`,
    );
    expect(() => psqlMetaArgument(input.detail ?? "")).not.toThrow();
  });

  it("shortens a long drift list so the input still parses", () => {
    const input = backupRestoredInput({
      backup: "b1",
      restoredAtIso: ISO,
      createdAt: null,
      extensionDrift: Array(500).fill("demo-ext 1.0.0 → not installed"),
    });
    expect(input.detail?.length).toBeLessThanOrEqual(ATTENTION_DETAIL_MAX_LENGTH);
    expect(input.detail?.endsWith("…")).toBe(true);
    expect(() => attentionInputSchema.parse(input)).not.toThrow();
  });

  it("shortens a long title without splitting a surrogate pair", () => {
    const input = backupRestoredInput({
      backup: `${"b".repeat(ATTENTION_TITLE_MAX_LENGTH - 22)}😀tail`,
      restoredAtIso: ISO,
      createdAt: null,
      extensionDrift: [],
    });
    expect(input.title.length).toBeLessThanOrEqual(ATTENTION_TITLE_MAX_LENGTH);
    expect(input.title.endsWith("b…")).toBe(true);
  });
});

describe("replayAndClose", () => {
  let rootDir: string;
  let infraDir: string;
  const key = Buffer.alloc(32, 7);
  let answers: (
    args: string[],
    input?: string,
  ) => { exitCode: number; stdout: string; stderr: string };

  function psqlCalls(): Array<{ args: string[]; input?: string }> {
    return (vi.mocked(execa).mock.calls as unknown as Array<[string, string[], { input?: string }]>)
      .filter(([, args]) => args.includes("psql"))
      .map(([, args, options]) => ({ args, input: options?.input }));
  }

  beforeEach(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "openmapx-restore-replay-"));
    infraDir = join(rootDir, "infra", "docker");
    writeFileSync(join(rootDir, "pnpm-workspace.yaml"), "packages: []\n");
    mkdirSync(join(rootDir, "services"));
    mkdirSync(join(infraDir, "data", "erasure"), { recursive: true, mode: 0o700 });
    mkdirSync(join(infraDir, "secrets"), { recursive: true, mode: 0o700 });
    const journal = join(infraDir, "data", "erasure", "journal.jsonl");
    initializeErasureJournal(journal, key, new Date("2000-01-01T00:00:00.000Z"));
    await appendErasureCompleted(journal, key, await appendErasureRequest(journal, key, "gone"));
    writeFileSync(join(infraDir, "secrets", "erasure-journal-key"), key.toString("base64url"), {
      mode: 0o444,
    });
    answers = (args) => {
      if (args.includes(RESTORE_REPLAY_MARKER_QUERY))
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ backup: "b1", restoredAt: ISO, translated: true })}\n`,
          stderr: "",
        };
      if (args.includes(RESTORED_USERS_QUERY))
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({ id: "gone" })}\n${JSON.stringify({ id: "kept" })}\n`,
          stderr: "",
        };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    vi.mocked(execa).mockImplementation(((
      _command: string,
      args: string[],
      options?: { input?: string },
    ) => Promise.resolve(answers(args, options?.input))) as never);
  });

  afterEach(() => {
    vi.mocked(execa).mockReset();
    vi.mocked(withHostTargets).mockClear();
    delete process.env.OPENMAPX_ROOT_DIR;
    rmSync(rootDir, { recursive: true, force: true });
  });

  const ctx = { composeArgs: ["compose"], cwd: "/" };
  const input = () => ({
    infraDir,
    serviceId: "postgis",
    database: "openmapx",
    backup: "b1",
    createdAt: T,
    extensionDrift: [],
  });

  it("reads the marker, erases journaled accounts, closes jobs, then clears the marker, all as the API role", async () => {
    await expect(replayAndClose(ctx, input())).resolves.toEqual({ erased: 1 });
    const calls = psqlCalls();
    expect(calls.map((call) => call.args[call.args.indexOf("-U") + 1])).toEqual(
      calls.map(() => "openmapx_api"),
    );
    expect(calls.map((call) => call.input ?? call.args.at(-1))).toEqual([
      RESTORE_REPLAY_MARKER_QUERY,
      RESTORED_USERS_QUERY,
      eraseRestoredUserScript("gone"),
      failRestoredJobsSql(),
      finalRestoreTransactionScript({
        restoredAtIso: ISO,
        audit: { backup: "b1", createdAt: T },
        attention: attentionUpsertStatement(
          backupRestoredInput({
            backup: "b1",
            restoredAtIso: ISO,
            createdAt: T,
            extensionDrift: [],
          }),
        ),
      }),
    ]);
    for (const call of calls)
      expect(call.args).toEqual(expect.arrayContaining(["-v", "ON_ERROR_STOP=1"]));
  });

  it("keeps the original eight bindings on a restored schema without translation columns", async () => {
    const answer = answers;
    answers = (args, stdin) =>
      args.includes(RESTORE_REPLAY_MARKER_QUERY)
        ? { exitCode: 0, stdout: JSON.stringify({ backup: "b1", restoredAt: ISO }), stderr: "" }
        : answer(args, stdin);
    await replayAndClose(ctx, input());
    const script = psqlCalls().at(-1)?.input ?? "";
    expect(script).toContain("INSERT INTO attention_item");
    expect(script).not.toContain("$9");
  });

  it("refuses when no restore is waiting for replay", async () => {
    const answer = answers;
    answers = (args, stdin) =>
      args.includes(RESTORE_REPLAY_MARKER_QUERY)
        ? { exitCode: 0, stdout: "", stderr: "" }
        : answer(args, stdin);
    await expect(replayAndClose(ctx, input())).rejects.toThrow("No restore is waiting for replay");
    expect(psqlCalls()).toHaveLength(1);
  });

  it("keeps the marker when an erasure fails", async () => {
    const answer = answers;
    answers = (args, stdin) =>
      stdin?.includes("_openmapx_erasure_subject")
        ? { exitCode: 3, stdout: "", stderr: "ERROR: refused" }
        : answer(args, stdin);
    await expect(replayAndClose(ctx, input())).rejects.toThrow("Unable to replay user erasure");
    expect(
      psqlCalls().some((call) => call.input?.includes("DELETE FROM restore_replay_pending")),
    ).toBe(false);
  });

  it("says so when the marker changed while replay ran", async () => {
    const answer = answers;
    answers = (args, stdin) =>
      stdin?.includes("DELETE FROM restore_replay_pending")
        ? {
            exitCode: 3,
            stdout: "",
            stderr: "ERROR:  the replay marker changed during replay",
          }
        : answer(args, stdin);
    await expect(replayAndClose(ctx, input())).rejects.toThrow(
      "The replay marker changed while replay ran",
    );
  });

  it("replay-erasures stops the API and data-manager, replays the marker's backup and leaves them stopped", async () => {
    process.env.OPENMAPX_ROOT_DIR = rootDir;
    const answer = answers;
    answers = (args, stdin) =>
      args.includes("ps")
        ? {
            exitCode: 0,
            stdout: ["postgis", "api", "data-manager"]
              .map((service) => JSON.stringify({ Service: service }))
              .join("\n"),
            stderr: "",
          }
        : answer(args, stdin);
    await replayErasuresCommand();
    expect(vi.mocked(withHostTargets).mock.calls[0]?.[0]).toEqual({
      kind: "backup.restore",
      targets: ["api", "data-manager", "postgis"],
    });
    const compose = (vi.mocked(execa).mock.calls as unknown as Array<[string, string[]]>).map(
      ([, args]) => args,
    );
    const stops = compose.filter((args) => args.includes("stop")).map((args) => args.at(-1));
    expect(stops).toEqual(["api", "data-manager"]);
    // The marker is read before anything is stopped.
    expect(compose.findIndex((args) => args.includes(RESTORE_REPLAY_MARKER_QUERY))).toBeLessThan(
      compose.findIndex((args) => args.includes("stop")),
    );
    expect(compose.some((args) => args.includes("start"))).toBe(false);
    const final = psqlCalls().at(-1);
    // The store no longer holds b1, so the time it was taken is unknown.
    expect(final?.input).toContain(psqlMetaArgument("b1"));
    expect(final?.input).toContain("at an unknown time");
  });

  it("replay-erasures refuses while a restore-instance run is open, and runs once it completed", async () => {
    process.env.OPENMAPX_ROOT_DIR = rootDir;
    const open = {
      version: 1 as const,
      runId: "r1",
      backup: "b1",
      manifestSha256: "a".repeat(64),
      cliRelease: null,
      startedAt: T,
      steps: { "1": { at: T } },
      wrote: [],
      lease: null,
      completedAt: null,
    };
    coreServices.writeRestoreInstanceState(infraDir, open);
    await expect(replayErasuresCommand()).rejects.toThrow(
      "A restore-instance run is open on this host; run `openmapx backup restore-instance b1 --resume`, which restores the rest of the backup before it replays",
    );
    expect(vi.mocked(withHostTargets)).not.toHaveBeenCalled();
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
    // The run's own replay step is not refused.
    await expect(replayAndClose(ctx, input())).resolves.toEqual({ erased: 1 });

    coreServices.writeRestoreInstanceState(infraDir, { ...open, completedAt: T });
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(replayErasuresCommand()).resolves.toBeUndefined();
    } finally {
      info.mockRestore();
    }
    expect(vi.mocked(withHostTargets)).toHaveBeenCalledOnce();
  });

  it("replay-erasures refuses an unreadable restore-instance progress file", async () => {
    process.env.OPENMAPX_ROOT_DIR = rootDir;
    mkdirSync(join(infraDir, "state"), { recursive: true });
    writeFileSync(join(infraDir, coreServices.RESTORE_INSTANCE_STATE_FILE), "{", { mode: 0o600 });
    await expect(replayErasuresCommand()).rejects.toThrow("openmapx backup restore-instance");
    expect(vi.mocked(execa)).not.toHaveBeenCalled();
  });

  it("replay-erasures stops nothing when no restore is waiting for replay", async () => {
    process.env.OPENMAPX_ROOT_DIR = rootDir;
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const answer = answers;
    answers = (args, stdin) =>
      args.includes("ps")
        ? {
            exitCode: 0,
            stdout: ["postgis", "api", "data-manager"]
              .map((service) => JSON.stringify({ Service: service }))
              .join("\n"),
            stderr: "",
          }
        : args.includes(RESTORE_REPLAY_MARKER_QUERY)
          ? { exitCode: 0, stdout: "", stderr: "" }
          : answer(args, stdin);
    try {
      await expect(replayErasuresCommand()).resolves.toBeUndefined();
      const compose = (vi.mocked(execa).mock.calls as unknown as Array<[string, string[]]>).map(
        ([, args]) => args,
      );
      expect(compose.some((args) => args.includes("stop") || args.includes("start"))).toBe(false);
      expect(psqlCalls().map((call) => call.args.at(-1))).toEqual([RESTORE_REPLAY_MARKER_QUERY]);
      expect(info.mock.calls.flat().join("\n")).toContain("No restore is waiting for replay");
    } finally {
      info.mockRestore();
    }
  });
});
