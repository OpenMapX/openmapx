import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A file that grows between the size check and the read: the size the check
// sees is replaced by a smaller one than the file holds.
const reportedSize = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const shrink = <T extends { size: number }>(stats: T): T => {
    if (reportedSize.value !== undefined) stats.size = reportedSize.value;
    return stats;
  };
  return {
    ...actual,
    statSync: ((...args: Parameters<typeof actual.statSync>) =>
      shrink(actual.statSync(...args) as import("node:fs").Stats)) as typeof actual.statSync,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) =>
      shrink(actual.fstatSync(...args) as import("node:fs").Stats)) as typeof actual.fstatSync,
  };
});

const { collectSettings, SETTING_FILE_MAX_BYTES } = await import("../src/lib/extension-admin");

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "openmapx-setting-file-"));
});
afterEach(() => {
  reportedSize.value = undefined;
  rmSync(directory, { recursive: true, force: true });
});

describe("--set-file", () => {
  it("never returns more than the limit from a file that grew after its size was checked", () => {
    const path = join(directory, "grown");
    writeFileSync(path, `SECRET_SENTINEL${"x".repeat(SETTING_FILE_MAX_BYTES)}`);
    reportedSize.value = 16;
    let thrown: unknown;
    let readLength: number | undefined;
    try {
      readLength = collectSettings([], [`relayToken=${path}`]).settings?.relayToken?.length;
    } catch (error) {
      thrown = error;
    }
    expect(readLength).toBeUndefined();
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(
      `The file for --set-file relayToken is larger than ${SETTING_FILE_MAX_BYTES} bytes`,
    );
    expect((thrown as Error).message).not.toContain("SECRET_SENTINEL");
  });

  it("reads a file of exactly the limit", () => {
    const path = join(directory, "full");
    writeFileSync(path, "x".repeat(SETTING_FILE_MAX_BYTES));
    expect(collectSettings([], [`relayToken=${path}`]).settings?.relayToken).toHaveLength(
      SETTING_FILE_MAX_BYTES,
    );
  });

  it("reads a value as it is, without one trailing newline", () => {
    const path = join(directory, "value");
    writeFileSync(path, "first line\nsecond line\r\n");
    expect(collectSettings([], [`relayToken=${path}`]).settings).toEqual({
      relayToken: "first line\nsecond line",
    });
  });

  it.each([
    ["a missing file", (dir: string) => join(dir, "missing"), "cannot be read"],
    ["a directory", (dir: string) => dir, "is not a regular file"],
    [
      "a FIFO without waiting for a writer",
      (dir: string) => {
        const path = join(dir, "fifo");
        execFileSync("mkfifo", [path], { timeout: 1000 });
        return path;
      },
      "is not a regular file",
    ],
    [
      "a file larger than the limit",
      (dir: string) => {
        const path = join(dir, "large");
        writeFileSync(path, "x".repeat(SETTING_FILE_MAX_BYTES + 1));
        return path;
      },
      `is larger than ${SETTING_FILE_MAX_BYTES} bytes`,
    ],
  ])("refuses %s", (_label, pathIn, message) => {
    expect(() => collectSettings([], [`relayToken=${pathIn(directory)}`])).toThrow(
      `The file for --set-file relayToken ${message}`,
    );
  });
});
