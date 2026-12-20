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
import { executionRowAdmitSchema } from ".";
import { type ExecutionRow, fileExecutionRows } from "./execution-rows";
import { AnchoredDirectory } from "./filesystem";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

const rowsDir = new URL("./__fixtures__/execution-rows-v1/", import.meta.url);
const ROW_KEY = "opk1_YwOW-QJO6AWC8DcWyc1QYuMejrXWzclb";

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
describe("execution rows version 1", () => {
  it("keeps the version-1 execution row fixtures byte for byte", () => {
    // Frozen once released: a change here is an host state format change.
    expect(sha256SumsOf(rowsDir)).toBe(fixture(rowsDir, "SHA256SUMS"));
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
});
