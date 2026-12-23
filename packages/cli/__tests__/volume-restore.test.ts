import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  RESTORE_VOLUMES_SCRIPT,
  unpackedArchiveBytes,
  VOLUMES_UNCHANGED_EXIT_CODE,
} from "../src/lib/volume-restore";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-volume-restore-"));
  mkdirSync(join(root, "backup"));
  mkdirSync(join(root, "target"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const volume = (index: number) => join(root, "target", String(index));

function writeFiles(directory: string, files: Record<string, string>): void {
  mkdirSync(directory, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(join(directory, name, ".."), { recursive: true });
    writeFileSync(join(directory, name), contents);
  }
}

/** Archives `files` the way a backup archives a volume. */
async function archive(name: string, files: Record<string, string>, mode = 0o755): Promise<void> {
  const source = join(root, `source-${name}`);
  writeFiles(source, files);
  chmodSync(source, mode);
  await execa("tar", ["-czf", join(root, "backup", name), "-C", source, "."]);
}

/** Runs the helper's script on directories that stand in for the container's mounts. */
function runScript(...archives: string[]) {
  const script = RESTORE_VOLUMES_SCRIPT.replaceAll("/target", join(root, "target")).replaceAll(
    "/backup",
    join(root, "backup"),
  );
  return execa("sh", ["-c", script, "sh", ...archives], { reject: false });
}

describe("the volume restore script", () => {
  it("replaces the contents of every volume, hidden files and the root's mode included", async () => {
    writeFiles(volume(1), { ".stale": "old", "nested/old.txt": "old", "same.txt": "old" });
    writeFiles(volume(2), { "other.txt": "old" });
    await archive("one.tar.gz", { ".hidden": "new", "nested/new.txt": "new", "same.txt": "new" });
    await archive("two.tar.gz", { "it's here.txt": "new" }, 0o700);

    const result = await runScript("one.tar.gz", "two.tar.gz");

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(readdirSync(volume(1)).sort()).toEqual([".hidden", "nested", "same.txt"]);
    expect(readdirSync(join(volume(1), "nested"))).toEqual(["new.txt"]);
    expect(readFileSync(join(volume(1), "same.txt"), "utf8")).toBe("new");
    expect(readdirSync(volume(2))).toEqual(["it's here.txt"]);
    expect(statSync(volume(2)).mode & 0o777).toBe(0o700);
  });

  it("empties a volume whose archive is empty", async () => {
    writeFiles(volume(1), { "old.txt": "old" });
    await archive("empty.tar.gz", {});

    expect((await runScript("empty.tar.gz")).exitCode).toBe(0);
    expect(readdirSync(volume(1))).toEqual([]);
  });

  it("leaves every volume as it was when one archive cannot be unpacked", async () => {
    writeFiles(volume(1), { "one.txt": "old" });
    writeFiles(volume(2), { "two.txt": "old" });
    await archive("one.tar.gz", { "one.txt": "new" });
    writeFileSync(join(root, "backup", "two.tar.gz"), "not an archive");

    const result = await runScript("one.tar.gz", "two.tar.gz");

    expect(result.exitCode).toBe(VOLUMES_UNCHANGED_EXIT_CODE);
    expect(readdirSync(volume(1))).toEqual(["one.txt"]);
    expect(readFileSync(join(volume(1), "one.txt"), "utf8")).toBe("old");
    expect(readdirSync(volume(2))).toEqual(["two.txt"]);
  });

  it("does not call a volume unchanged that an earlier restore left half replaced", async () => {
    writeFiles(volume(1), {
      ".openmapx-replaced/old.txt": "old",
      ".openmapx-restore/rest.txt": "new",
      "part.txt": "new",
    });
    writeFileSync(join(root, "backup", "broken.tar.gz"), "not an archive");

    const failed = await runScript("broken.tar.gz");
    expect(failed.exitCode).not.toBe(0);
    expect(failed.exitCode).not.toBe(VOLUMES_UNCHANGED_EXIT_CODE);

    await archive("whole.tar.gz", { "part.txt": "whole", "rest.txt": "whole" });
    expect((await runScript("whole.tar.gz")).exitCode).toBe(0);
    expect(readdirSync(volume(1)).sort()).toEqual(["part.txt", "rest.txt"]);
    expect(existsSync(join(volume(1), ".openmapx-replaced"))).toBe(false);
  });
});

describe("unpackedArchiveBytes", () => {
  it("counts what an archive unpacks to, not its own size", async () => {
    await archive("large.tar.gz", { "zeros.txt": "0".repeat(1_000_000) });
    const file = join(root, "backup", "large.tar.gz");
    expect(statSync(file).size).toBeLessThan(100_000);
    const bytes = await unpackedArchiveBytes(file);
    expect(bytes).toBeGreaterThanOrEqual(1_000_000);
    expect(bytes).toBeLessThan(1_100_000);
  });

  it("refuses a file that is not a readable archive", async () => {
    const file = join(root, "backup", "broken.tar.gz");
    writeFileSync(file, "not an archive");
    await expect(unpackedArchiveBytes(file)).rejects.toThrow("Backup archive cannot be read");
  });
});
