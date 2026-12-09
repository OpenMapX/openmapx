import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { backupPruneInventory } from "../backup-prune-plan";

let infra: string;
const at = new Date("2026-08-31T00:00:00.000Z");
function archive(name: string, createdAt: string, expiresAt?: string) {
  const dir = join(infra, "backups", name);
  mkdirSync(dir, { mode: 0o755, recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      formatVersion: 1,
      name,
      createdAt,
      scope: "instance",
      labels: {},
      expiresAt,
      services: [],
    }),
    { mode: 0o644 },
  );
  writeFileSync(join(dir, "archive.tar.gz"), "synthetic archive", { mode: 0o644 });
  return dir;
}
beforeEach(() => {
  infra = mkdtempSync(join(tmpdir(), "openmapx-prune-plan-"));
  mkdirSync(join(infra, "backups"), { mode: 0o755 });
});
afterEach(() => rmSync(infra, { recursive: true, force: true }));
it("previews only the original eligible set and does not write archive metadata", () => {
  const dir = archive("old", "2026-07-01T00:00:00.000Z"),
    before = readFileSync(join(dir, "manifest.json"));
  archive("boundary", "2026-08-01T00:00:00.000Z");
  const plan = backupPruneInventory(infra, 30, at);
  expect(plan.candidates.map((entry) => entry.backupId)).toEqual(["old"]);
  expect(plan.retainedCount).toBe(1);
  expect(readFileSync(join(dir, "manifest.json"))).toEqual(before);
});
it("binds newly created archives and byte-identical inode replacements", () => {
  const dir = archive("old", "2026-07-01T00:00:00.000Z"),
    before = backupPruneInventory(infra, 30, at);
  const path = join(dir, "manifest.json");
  writeFileSync(`${path}.new`, readFileSync(path), { mode: 0o644 });
  renameSync(`${path}.new`, path);
  expect(backupPruneInventory(infra, 30, at).inventoryDigest).not.toBe(before.inventoryDigest);
  const replaced = backupPruneInventory(infra, 30, at);
  archive("new", "2026-08-20T00:00:00.000Z");
  expect(backupPruneInventory(infra, 30, at).inventoryDigest).not.toBe(replaced.inventoryDigest);
});
it("keeps stamped ceilings and reports unreadable metadata separately", () => {
  archive("stamped", "2026-08-01T00:00:00.000Z", "2026-08-15T00:00:00.000Z");
  const broken = archive("broken", "2026-08-20T00:00:00.000Z");
  writeFileSync(join(broken, "manifest.json"), "broken", { mode: 0o644 });
  utimesSync(broken, at, at);
  const plan = backupPruneInventory(infra, 365, at);
  expect(plan.candidates.map((entry) => entry.backupId)).toEqual(["stamped"]);
  expect(plan.corruptBackups).toEqual(["broken"]);
});
it("records a backup holding a link as skipped instead of a candidate", () => {
  const dir = archive("old", "2026-07-01T00:00:00.000Z");
  expect(backupPruneInventory(infra, 30, at).candidates).toHaveLength(1);
  symlinkSync(join(dir, "manifest.json"), join(dir, "link"));
  const plan = backupPruneInventory(infra, 30, at);
  expect(plan.candidates).toEqual([]);
  expect(plan.skipped).toEqual([{ backupId: "old", reason: "unsafe_member" }]);
});
it("skips the lock and import leftovers", () => {
  archive("old", "2026-07-01T00:00:00.000Z");
  mkdirSync(join(infra, "backups", ".import-0123456789abcdef"), { mode: 0o700 });
  writeFileSync(join(infra, "backups", ".backup-store.lock"), "{}");
  writeFileSync(join(infra, "backups", ".backup-store.lock.reclaim"), "");
  expect(backupPruneInventory(infra, 30, at)).toMatchObject({
    skipped: [],
    importLeftovers: [".import-0123456789abcdef"],
    candidates: [{ backupId: "old" }],
  });
});
it("records an entry with an unsafe member as skipped and still plans the rest", () => {
  archive("old1", "2026-07-01T00:00:00.000Z");
  archive("old2", "2026-07-01T00:00:00.000Z");
  // A member others may write stands in for one owned by another user, which
  // needs root to create; both fail the same member check.
  chmodSync(join(infra, "backups", "old1", "archive.tar.gz"), 0o666);
  const plan = backupPruneInventory(infra, 30, at);
  expect(plan.skipped).toEqual([{ backupId: "old1", reason: "unsafe_member" }]);
  expect(plan.candidates.map((c) => c.backupId)).toEqual(["old2"]);
});
it.skipIf(process.getuid?.() !== 0)(
  "records an entry with a member owned by another user as skipped",
  () => {
    archive("old1", "2026-07-01T00:00:00.000Z");
    archive("old2", "2026-07-01T00:00:00.000Z");
    chownSync(join(infra, "backups", "old1", "archive.tar.gz"), 4242, 4242);
    const plan = backupPruneInventory(infra, 30, at);
    expect(plan.skipped).toEqual([{ backupId: "old1", reason: "unsafe_member" }]);
    expect(plan.candidates.map((c) => c.backupId)).toEqual(["old2"]);
  },
);
it.each([
  ["a stray file", "notes.txt", { backupId: "notes.txt", reason: "not_directory" }],
  ["a symbolic link", "link", { backupId: "link", reason: "not_directory" }],
  ["an odd name", "has space", { backupId: null, reason: "unsafe_name" }],
  ["another dot name", ".hidden", { backupId: null, reason: "unsafe_name" }],
])("skips %s", (_n, name, skipped) => {
  const target = join(infra, "backups", name);
  if (name === "notes.txt") writeFileSync(target, "notes", { mode: 0o600 });
  else if (name === "link") symlinkSync(archive("elsewhere", "2026-08-30T00:00:00.000Z"), target);
  else mkdirSync(target, { mode: 0o700 });
  archive("old2", "2026-07-01T00:00:00.000Z");
  const plan = backupPruneInventory(infra, 30, at);
  expect(plan.candidates.map((c) => c.backupId)).toEqual(["old2"]);
  expect(plan.skipped).toEqual([skipped]);
});
it("binds skipped entries into the inventory digest", () => {
  archive("old", "2026-07-01T00:00:00.000Z");
  const before = backupPruneInventory(infra, 30, at).inventoryDigest;
  mkdirSync(join(infra, "backups", "has space"), { mode: 0o700 });
  expect(backupPruneInventory(infra, 30, at).inventoryDigest).not.toBe(before);
});
it("refuses a store root it cannot trust", () => {
  archive("old", "2026-07-01T00:00:00.000Z");
  chmodSync(join(infra, "backups"), 0o777);
  try {
    expect(() => backupPruneInventory(infra, 30, at)).toThrow();
  } finally {
    chmodSync(join(infra, "backups"), 0o755);
  }
});
it("plans 512 backups", () => {
  for (let index = 0; index < 512; index++)
    mkdirSync(join(infra, "backups", `b${String(index).padStart(3, "0")}`), { mode: 0o700 });
  writeFileSync(join(infra, "backups", ".backup-store.lock"), "{}");
  writeFileSync(join(infra, "backups", ".backup-store.lock.reclaim"), "");
  expect(() => backupPruneInventory(infra, 30, at)).not.toThrow();
});
