import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARCHIVE_VOLUME_SCRIPT,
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

/** The helper's script, on directories that stand in for the container's mounts. */
function restoreScript(): string {
  // The Linux helper uses GNU/BusyBox flags. On macOS stat uses -f and
  // bsdtar needs -p to restore the mode of an existing root directory.
  const script =
    process.platform === "darwin"
      ? RESTORE_VOLUMES_SCRIPT.replace(
          "tar --numeric-owner -xzf",
          "/usr/bin/tar --numeric-owner -xpzf",
        )
          .replaceAll("stat -c %u:%g", "/usr/bin/stat -f %u:%g")
          .replaceAll("stat -c %a", "/usr/bin/stat -f %Lp")
      : RESTORE_VOLUMES_SCRIPT;
  return script
    .replaceAll("/target", join(root, "target"))
    .replaceAll("/backup", join(root, "backup"));
}

function runScript(...archives: string[]) {
  return execa("sh", ["-c", restoreScript(), "sh", ...archives], { reject: false });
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

  it("removes the unpacked copy when it is stopped while unpacking", async () => {
    writeFiles(volume(1), { "one.txt": "old" });
    writeFiles(volume(2), { "two.txt": "old" });
    await archive("one.tar.gz", { "one.txt": "new" });
    // tar waits for the rest of a pipe that stays open.
    const endless = join(root, "backup", "endless.tar.gz");
    await execa("mkfifo", [endless]);
    const writer = openSync(endless, constants.O_RDWR);

    const running = spawn("sh", ["-c", restoreScript(), "sh", "one.tar.gz", "endless.tar.gz"]);
    await vi.waitFor(() => expect(existsSync(join(volume(2), ".openmapx-restore"))).toBe(true));
    const exited = once(running, "exit");
    running.kill("SIGTERM");
    const [exitCode] = await exited;
    closeSync(writer);

    expect(exitCode).toBe(VOLUMES_UNCHANGED_EXIT_CODE);
    expect(readdirSync(volume(1))).toEqual(["one.txt"]);
    expect(readFileSync(join(volume(1), "one.txt"), "utf8")).toBe("old");
    expect(readdirSync(volume(2))).toEqual(["two.txt"]);
  });

  it("finishes the replacement when it is stopped in the middle of it", async () => {
    writeFiles(volume(1), { "a.txt": "old", "b.txt": "old" });
    await archive("one.tar.gz", { "a.txt": "new", "b.txt": "new" });
    // Every rename asks the script to stop first.
    const bin = join(root, "bin");
    writeFiles(bin, { mv: '#!/bin/sh\nkill -TERM "$SCRIPT"\nexec /bin/mv "$@"\n' });
    chmodSync(join(bin, "mv"), 0o755);

    const result = await execa(
      "sh",
      ["-c", `export SCRIPT=$$\n${restoreScript()}`, "sh", "one.tar.gz"],
      { reject: false, env: { PATH: `${bin}:${process.env.PATH}` } },
    );

    expect(result.exitCode).toBe(0);
    expect(readdirSync(volume(1)).sort()).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(volume(1), "b.txt"), "utf8")).toBe("new");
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

describe("the volume archive script", () => {
  const archiveVolume = async (files: Record<string, string>) => {
    const source = join(root, "source");
    writeFiles(source, files);
    const output = join(root, "volume.tar.gz");
    // bsdtar needs an explicit anchor to exclude only the root staging directory.
    const script =
      process.platform === "darwin"
        ? ARCHIVE_VOLUME_SCRIPT.replace("exec tar ", "exec /usr/bin/tar ").replace(
            "--exclude=./",
            "--exclude=^./",
          )
        : ARCHIVE_VOLUME_SCRIPT;
    const result = await execa(
      "sh",
      ["-c", `(${script.replaceAll("/source", source)}) > "$1"`, "sh", output],
      { reject: false },
    );
    return { result, output };
  };

  it("leaves out the copy an interrupted restore unpacked, at the root only", async () => {
    const { result, output } = await archiveVolume({
      ".hidden": "live",
      ".openmapx-restore/partial.txt": "unpacked",
      "nested/.openmapx-restore/file.txt": "live",
    });

    expect(result.exitCode).toBe(0);
    const { stdout } = await execa("tar", ["-tzf", output]);
    expect(stdout.split("\n").sort()).toEqual([
      "./",
      "./.hidden",
      "./nested/",
      "./nested/.openmapx-restore/",
      "./nested/.openmapx-restore/file.txt",
    ]);
  });

  it("refuses a volume that an interrupted restore left half replaced", async () => {
    const { result } = await archiveVolume({
      ".openmapx-replaced/old.txt": "old",
      "part.txt": "new",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("run that restore again");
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
