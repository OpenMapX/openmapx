import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

it("reads a later release's record and keeps what it does not understand when it rewrites", () => {
  const infraDir = infra();
  mkdirSync(releaseCacheDirectory(infraDir), { recursive: true, mode: 0o700 });
  const fixture = readFileSync(
    new URL("../__fixtures__/release-checks-later.json", import.meta.url),
    "utf8",
  );
  writeFileSync(checksPath(infraDir), fixture, { mode: 0o600 });
  expect(checkedRelease(infraDir, "stable")).toMatchObject({
    selector: "stable",
    manifestDigest: "a".repeat(64),
    ociDigest: oci(1),
    checkedAt: "2026-12-01T00:00:00.000Z",
  });
  expect(checkedRelease(infraDir, "preview")).toBeNull();

  recordReleaseCheck(infraDir, {
    selector: "main",
    manifestDigest: "c".repeat(64),
    ociDigest: null,
    checkedAt: "2026-12-03T00:00:00.000Z",
  });
  const original = JSON.parse(fixture);
  const rewritten = JSON.parse(readFileSync(checksPath(infraDir), "utf8"));
  expect(rewritten.version).toBe(1);
  expect(rewritten.laterSetting).toEqual(original.laterSetting);
  expect(rewritten.checks.stable).toEqual(original.checks.stable);
  expect(rewritten.checks.preview).toEqual(original.checks.preview);
  expect(rewritten.checks.main).toEqual({
    selector: "main",
    manifestDigest: "c".repeat(64),
    ociDigest: null,
    checkedAt: "2026-12-03T00:00:00.000Z",
  });
  expect(checkedRelease(infraDir, "stable")?.manifestDigest).toBe("a".repeat(64));
});

it("keeps at most 64 entries, unparsable ones included", () => {
  const infraDir = infra();
  mkdirSync(releaseCacheDirectory(infraDir), { recursive: true, mode: 0o700 });
  const checks = Object.fromEntries(
    Array.from({ length: 70 }, (_, index) => [
      `later-${index}`,
      { selector: `later-${index}`, checkedAt: "a later format" },
    ]),
  );
  writeFileSync(checksPath(infraDir), JSON.stringify({ version: 1, checks }), { mode: 0o600 });
  recordReleaseCheck(infraDir, {
    selector: "stable",
    manifestDigest: "b".repeat(64),
    ociDigest: oci(2),
    checkedAt: "2026-12-02T00:00:00.000Z",
  });
  const rewritten = JSON.parse(readFileSync(checksPath(infraDir), "utf8"));
  expect(Object.keys(rewritten.checks)).toHaveLength(64);
  expect(checkedRelease(infraDir, "stable")?.manifestDigest).toBe("b".repeat(64));
});

it("refuses a release check directory others can reach", () => {
  const infraDir = infra();
  const dir = releaseCacheDirectory(infraDir);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o750);
  expect(() => checkedRelease(infraDir, "stable")).toThrow(/Unsafe release cache/);
});
