import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { executionRowAdmitSchema, journalExecutionAdmitSchema } from ".";
import {
  type ExecutionRow,
  fileExecutionRows,
  journalExecutionSchema,
  journalFileRows,
} from "./execution-rows";
import { AnchoredDirectory } from "./filesystem";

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

  it("reads a journal execution loosely and admits one strictly", () => {
    const later = JSON.parse(fixture(journalDir, "jobs-later.json"));
    const execution = later.jobs[0].execution;
    expect(journalExecutionSchema.parse(execution)).toMatchObject({ laterExecutionField: 1 });
    expect(journalExecutionAdmitSchema.safeParse(execution).success).toBe(false);
    const current = JSON.parse(fixture(journalDir, "jobs.json"));
    expect(journalExecutionAdmitSchema.safeParse(current.jobs[0].execution).success).toBe(true);
  });
});
