import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { executionRowAdmitSchema, journalExecutionAdmitSchema } from ".";
import { controlDigest } from "./control-records";
import { verifyControlEffectSettlement } from "./execution-record";
import {
  type ExecutionRow,
  fileExecutionRows,
  journalExecutionSchema,
  journalFileRows,
} from "./execution-rows";
import { AnchoredDirectory } from "./filesystem";
import {
  closeControlInstallation,
  openControlInstallation,
  provisionControlDirectories,
} from "./private-records";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

const rowsDir = new URL("./__fixtures__/execution-rows-v1/", import.meta.url);
const journalDir = new URL("./__fixtures__/journal-v1/", import.meta.url);
const ROW_KEY = "opk1_YwOW-QJO6AWC8DcWyc1QYuMejrXWzclb";
const PREPARE_KEY = "opk1_t1_0001a236a03a00_BwcHBwcHBwcHBwcHBwcHBw";
const DRAINING_KEY = "opk1_t1_0001a233a4ad40_CQkJCQkJCQkJCQkJCQkJCQ";

function sha256SumsOf(directory: URL): string {
  return readdirSync(fileURLToPath(directory))
    .filter((name) => name !== "SHA256SUMS")
    .sort()
    .map(
      (name) =>
        `${createHash("sha256")
          .update(readFileSync(new URL(name, directory)))
          .digest("hex")}  ${name}\n`,
    )
    .join("");
}

const roots: string[] = [];
const opened: AnchoredDirectory[] = [];
afterEach(() => {
  vi.mocked(openSync).mockReset();
  for (const directory of opened.splice(0)) directory.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), "omx-rows-contract-"));
  roots.push(root);
  return root;
}
function anchored(root: string): AnchoredDirectory {
  const directory = new AnchoredDirectory(root);
  opened.push(directory);
  return directory;
}
/** A private root whose rows directory holds `text` as the row of `key`. */
function privateRootWithText(text: string, key: string) {
  const root = temporary();
  mkdirSync(join(root, "executions"), { mode: 0o700 });
  writeFileSync(join(root, "executions", `${key}.json`), text, { mode: 0o600 });
  return { root, rows: fileExecutionRows(anchored(root)) };
}
const fixture = (directory: URL, name: string) => readFileSync(new URL(name, directory), "utf8");
const readRowFile = (root: string, key: string) =>
  JSON.parse(readFileSync(join(root, "executions", `${key}.json`), "utf8"));
/** An infrastructure directory whose agent journal is the fixture `name`. */
function infraDirWithJournal(name: string): string {
  const root = temporary();
  mkdirSync(join(root, "state", "ops-agent"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "state", "ops-agent", "jobs.json"), fixture(journalDir, name), {
    mode: 0o600,
  });
  return root;
}

describe("execution rows version 1", () => {
  it("keeps the version-1 execution row and journal fixtures byte for byte", () => {
    // Frozen once released: a change here is an agent state format change.
    expect(sha256SumsOf(rowsDir)).toBe(fixture(rowsDir, "SHA256SUMS"));
    expect(sha256SumsOf(journalDir)).toBe(fixture(journalDir, "SHA256SUMS"));
  });

  it("reads the version-1 row of a fixed CLI child", async () => {
    const { rows } = privateRootWithText(fixture(rowsDir, "row.json"), ROW_KEY);
    const row = await rows.read(ROW_KEY);
    expect(row?.admission).toMatchObject({ kind: "data.update", serviceIds: ["data-manager"] });
    expect(row?.admission.plan.map((child) => [child.phase, child.recipient])).toEqual([
      ["data-step", "data-manager"],
    ]);
    expect(row?.progress.phase).toBe("held");
    expect(row?.progress.children).toHaveLength(1);
  });

  it.each([1, 2])(
    "retries at most once after replacement between open and fstat (%i replacements)",
    async (replacements) => {
      const { rows, root } = privateRootWithText(fixture(rowsDir, "row.json"), ROW_KEY);
      const replacement = join(root, "replacement");
      const later = fixture(rowsDir, "row-later.json");
      const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
      let opened = 0;
      vi.mocked(openSync).mockImplementation((path, flags, mode) => {
        const fd = fs.openSync(path, flags, mode);
        if (String(path).endsWith(`/${ROW_KEY}.json`) && ++opened <= replacements) {
          writeFileSync(replacement, later, { mode: 0o600 });
          renameSync(replacement, path);
        }
        return fd;
      });
      if (replacements === 1)
        expect(await rows.read(ROW_KEY)).toMatchObject({ laterRowField: { a: 1 } });
      else await expect(rows.read(ROW_KEY)).rejects.toThrow("Regular file changed during read");
    },
  );

  it("still refuses a row with an extra hardlink", async () => {
    const { rows, root } = privateRootWithText(fixture(rowsDir, "row.json"), ROW_KEY);
    linkSync(join(root, "executions", `${ROW_KEY}.json`), join(root, "extra"));
    await expect(rows.read(ROW_KEY)).rejects.toThrow("Unsafe or oversized regular file");
  });

  it("reads an execution row a later release wrote and keeps its unknown fields when the progress changes", async () => {
    const { root, rows } = privateRootWithText(fixture(rowsDir, "row-later.json"), ROW_KEY);
    expect((await rows.read(ROW_KEY))?.progress.phase).toBe("held");
    await rows.update(ROW_KEY, (progress) => {
      progress.settledAt = 1_796_123_000_000;
    });
    const written = readRowFile(root, ROW_KEY);
    expect(written.laterRowField).toEqual({ a: 1 });
    expect(written.admission.laterAdmissionField).toBe("kept");
    expect(written.admission.plan[0].laterPlannedChildField).toBe(3);
    expect(written.progress.laterProgressField).toBe(2);
    expect(written.progress.children[0].laterChildField).toBe(true);
    expect(written.progress.settledAt).toBe(1_796_123_000_000);
  });

  it("admits only a row this release can write", async () => {
    const row = JSON.parse(fixture(rowsDir, "row.json")) as ExecutionRow;
    const later = { ...row, admission: { ...row.admission, laterAdmissionField: "x" } };
    expect(executionRowAdmitSchema.safeParse(later).success).toBe(false);
    await expect(fileExecutionRows(anchored(temporary())).admit(later)).rejects.toThrow();
    const root = temporary();
    await expect(fileExecutionRows(anchored(root)).admit(row)).resolves.toBe("admitted");
    expect(readFileSync(join(root, "executions", `${ROW_KEY}.json`), "utf8")).toBe(
      fixture(rowsDir, "row.json"),
    );
    // A retained row with fields this release does not know is never the same admission.
    const { rows } = privateRootWithText(fixture(rowsDir, "row-later.json"), ROW_KEY);
    await expect(rows.admit(row)).rejects.toThrow("Conflicting retained execution identity");
  });

  it("fails a row with an unknown phase closed", async () => {
    const later = JSON.parse(fixture(rowsDir, "row-later.json"));
    const { rows } = privateRootWithText(
      JSON.stringify({ ...later, progress: { ...later.progress, phase: "draining" } }),
      ROW_KEY,
    );
    await expect(rows.read(ROW_KEY)).rejects.toThrow();
    const recipient = structuredClone(later);
    recipient.admission.plan[0].recipient = "future-helper";
    await expect(
      privateRootWithText(JSON.stringify(recipient), ROW_KEY).rows.read(ROW_KEY),
    ).rejects.toThrow();
  });

  it("journalFileRows reads the later release's prepare row and leaves the rows it cannot read absent", async () => {
    const rows = journalFileRows(infraDirWithJournal("jobs-later.json"));
    const prepare = await rows.read(PREPARE_KEY);
    expect(prepare?.admission.kind).toBe("configurationMaintenance.prepare");
    expect(prepare?.admission.reservations.map((slot) => slot.phase)).toEqual(["release-handoff"]);
    expect(await rows.read(DRAINING_KEY)).toBeUndefined();
    expect(rows.owns(DRAINING_KEY)).toBe(false);
  });

  // The agent no longer admits `release.finish` or `release.revert`: the
  // host operator's CLI finishes and reverts an update. A row an earlier agent
  // settled with the retired receipt is read, but never as settled.
  describe("a finish or revert root an earlier agent settled without an attempt", () => {
    const REVERT_KEY = "opk1_t1_0001a236bbb140_CQkJCQkJCQkJCQkJCQkJCQ";
    const installations: ReturnType<typeof openControlInstallation>[] = [];
    afterEach(() => {
      for (const installation of installations.splice(0)) closeControlInstallation(installation);
    });
    /** The agent's control records over a journal holding `text`. */
    async function agentRecords(text: string) {
      const root = temporary();
      mkdirSync(join(root, "data"), { mode: 0o700 });
      mkdirSync(join(root, "state", "ops-agent"), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, "state", "ops-agent", "jobs.json"), text, { mode: 0o600 });
      await provisionControlDirectories(root);
      const installation = openControlInstallation({ infraDir: root, role: "ops-agent" });
      installations.push(installation);
      const row = await journalFileRows(root).read(REVERT_KEY);
      if (!row) throw Error("Fixture row missing");
      return { installation, row };
    }

    it("refuses the version-1 journal's retired release-attempt-not-written receipt closed", async () => {
      const { installation, row } = await agentRecords(
        fixture(journalDir, "jobs-release-not-written.json"),
      );
      expect(row.admission.kind).toBe("release.revert");
      expect(row.progress.settlement?.receipt).toEqual({
        kind: "release-attempt-not-written",
        updateId: "8b4a5f6e-7d8c-49ba-8d9e-8f7a6b5c4d32",
        leaseId: "4b3c2d1e-0f9a-48b7-a6c5-d4e3f2a1b0c9",
      });
      const refused = await verifyControlEffectSettlement(
        installation,
        row.admission.execution,
      ).catch((error: unknown) => error);
      // Its root stays fenced until the operator resolves it on the host.
      expect(refused).toBeInstanceOf(ZodError);
      expect((refused as ZodError).issues).toEqual([expect.objectContaining({ path: ["kind"] })]);
    });

    it("fails a settlement whose receipt kind this release does not know closed", async () => {
      // An earlier release reads this file's receipt kind the way this
      // release reads a kind a later one adds: as no settlement at all.
      const journal = JSON.parse(fixture(journalDir, "jobs-release-not-written.json"));
      const settlement = journal.jobs[0].execution.progress.settlement;
      settlement.receipt = { ...settlement.receipt, kind: "release-attempt-later-kind" };
      settlement.terminalReceiptDigest = controlDigest(settlement.receipt);
      const { installation, row } = await agentRecords(JSON.stringify(journal));
      expect(row.progress.settlement?.receipt.kind).toBe("release-attempt-later-kind");
      const refused = await verifyControlEffectSettlement(
        installation,
        row.admission.execution,
      ).catch((error: unknown) => error);
      // The receipt's kind is what is refused, not the row or its digest.
      expect(refused).toBeInstanceOf(ZodError);
      expect((refused as ZodError).issues).toEqual([expect.objectContaining({ path: ["kind"] })]);
    });
  });

  it("reads a journal execution loosely and admits one strictly", () => {
    const later = JSON.parse(fixture(journalDir, "jobs-later.json"));
    const execution = later.jobs[0].execution;
    expect(journalExecutionSchema.parse(execution)).toMatchObject({ laterExecutionField: 1 });
    expect(journalExecutionAdmitSchema.safeParse(execution).success).toBe(false);
    const current = JSON.parse(fixture(journalDir, "jobs.json"));
    expect(journalExecutionAdmitSchema.safeParse(current.jobs[0].execution).success).toBe(true);
  });
});
