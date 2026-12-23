import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "..", "scripts", "openmapx-entrypoint.sh");
const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "service.json"), "utf8"),
) as {
  container: { entrypoint: string[]; command: string[] };
  bindMounts: { source: string; target: string; readOnly: boolean }[];
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-valkey-"));
  // Stands in for the image's entrypoint: prints its arguments, one per line.
  writeFileSync(join(root, "stock"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function start(): string[] {
  return execFileSync("/bin/sh", [script, ...manifest.container.command], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      OPENMAPX_VALKEY_STOCK_ENTRYPOINT: join(root, "stock"),
      OPENMAPX_CGROUP_DIRECTORY: root,
    },
  })
    .trim()
    .split("\n");
}

describe("Valkey entrypoint", () => {
  it.each([
    ["cgroup v2", "memory.max"],
    ["cgroup v1", "memory/memory.limit_in_bytes"],
  ])("keeps data within three quarters of a %s memory limit", (_version, file) => {
    mkdirSync(join(root, "memory"));
    writeFileSync(join(root, file), `${512 * 1024 * 1024}\n`);

    expect(start()).toEqual([
      ...manifest.container.command,
      "--maxmemory",
      String(384 * 1024 * 1024),
      "--maxmemory-policy",
      "volatile-lru",
      "--maxmemory-samples",
      "10",
    ]);
  });

  it("adds nothing when the container has no memory limit", () => {
    writeFileSync(join(root, "memory.max"), "max\n");
    expect(start()).toEqual(manifest.container.command);
  });

  it("adds nothing when the limit cannot be read", () => {
    expect(start()).toEqual(manifest.container.command);
  });

  it("is mounted where the manifest starts it", () => {
    expect(manifest.bindMounts).toContainEqual({
      source: "scripts/openmapx-entrypoint.sh",
      target: manifest.container.entrypoint[1],
      readOnly: true,
    });
  });
});
