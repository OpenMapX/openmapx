import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { releaseCacheDirectory } from "../release-cache";
import { checkedRelease, recordReleaseCheck } from "../release-check-record";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function infra(): string {
  const root = mkdtempSync(join(tmpdir(), "openmapx-release-check-"));
  roots.push(root);
  return root;
}

function oci(digit: number): string {
  return `sha256:${String(digit).repeat(64)}`;
}

function checksPath(infraDir: string): string {
  return join(releaseCacheDirectory(infraDir), "checks.json");
}

it("returns the newest check under the current selector only", () => {
  const infraDir = infra();
  recordReleaseCheck(infraDir, {
    selector: "main",
    manifestDigest: "a".repeat(64),
    ociDigest: oci(1),
    checkedAt: "2026-12-01T00:00:00.000Z",
  });
  recordReleaseCheck(infraDir, {
    selector: "stable",
    manifestDigest: "b".repeat(64),
    ociDigest: oci(2),
    checkedAt: "2026-12-02T00:00:00.000Z",
  });
  expect(checkedRelease(infraDir, "main")).toMatchObject({
    selector: "main",
    manifestDigest: "a".repeat(64),
    ociDigest: oci(1),
    checkedAt: "2026-12-01T00:00:00.000Z",
  });
  expect(checkedRelease(infraDir, "stable")).toMatchObject({
    selector: "stable",
    manifestDigest: "b".repeat(64),
    ociDigest: oci(2),
    checkedAt: "2026-12-02T00:00:00.000Z",
  });
  expect(checkedRelease(infraDir, "preview")).toBeNull();
});

it("reads an unparsable record as no check", () => {
  const infraDir = infra();
  mkdirSync(releaseCacheDirectory(infraDir), { recursive: true, mode: 0o700 });
  writeFileSync(checksPath(infraDir), "{", { mode: 0o600 });
  expect(checkedRelease(infraDir, "main")).toBeNull();
});

it("refuses a release check directory others can reach", () => {
  const infraDir = infra();
  const dir = releaseCacheDirectory(infraDir);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o750);
  expect(() => checkedRelease(infraDir, "stable")).toThrow(/Unsafe release cache/);
});
