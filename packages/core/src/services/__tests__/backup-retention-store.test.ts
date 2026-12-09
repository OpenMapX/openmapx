import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { backupPruneInventory } from "../backup-prune-plan";
import {
  assertBackupStoreHasRoom,
  BACKUP_STORE_MAX_ENTRIES,
  backupStoreLockPath,
  isBackupImportEntry,
  retainBackupExpiryCeilings,
  withBackupRetentionPolicyChange,
  withBackupStoreLock,
} from "../backup-retention-store";
import { readLockHolder, withRecoverableLock } from "../recoverable-lock";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-backup-policy-"));
  mkdirSync(join(root, "backups", "original"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(root, "backups", "original", "manifest.json"),
    JSON.stringify({
      formatVersion: 1,
      name: "original",
      createdAt: "2026-08-01T00:00:00.000Z",
      scope: "instance",
      labels: {},
      services: [],
    }),
    { mode: 0o600 },
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it("keeps the existing backup lock through policy publication and preserves shorter ceilings", async () => {
  await withBackupRetentionPolicyChange(root, 30, 60, async () => {
    expect(readLockHolder(backupStoreLockPath(root))?.purpose).toBe("backup-store");
    await expect(
      withRecoverableLock(backupStoreLockPath(root), { purpose: "other", waitMs: 0 }, () => {}),
    ).rejects.toThrow(/held by backup-store/);
    const manifest = JSON.parse(
      readFileSync(join(root, "backups", "original", "manifest.json"), "utf8"),
    );
    expect(manifest.expiresAt).toBe("2026-08-31T00:00:00.000Z");
  });
  retainBackupExpiryCeilings(root, 10);
  retainBackupExpiryCeilings(root, 365);
  expect(
    JSON.parse(readFileSync(join(root, "backups", "original", "manifest.json"), "utf8")).expiresAt,
  ).toBe("2026-08-11T00:00:00.000Z");
});
it("keeps a stricter expiry when the later configuration commit fails", async () => {
  await expect(
    withBackupRetentionPolicyChange(root, 30, 5, async () => {
      throw Error("commit refused");
    }),
  ).rejects.toThrow("commit refused");
  expect(
    JSON.parse(readFileSync(join(root, "backups", "original", "manifest.json"), "utf8")).expiresAt,
  ).toBe("2026-08-06T00:00:00.000Z");
});
it.each(["symlink", "hardlink"])(
  "leaves a %s manifest untouched, reports it and still publishes the policy",
  async (mode) => {
    const path = join(root, "backups", "original", "manifest.json"),
      other = join(root, "foreign.json"),
      before = readFileSync(path);
    writeFileSync(other, before, { mode: 0o600 });
    rmSync(path);
    if (mode === "symlink") symlinkSync(other, path);
    else linkSync(other, path);
    expect(retainBackupExpiryCeilings(root, 30)).toEqual({ skipped: ["original"] });
    let published = false;
    await withBackupRetentionPolicyChange(root, 30, 60, async () => {
      published = true;
    });
    expect(published).toBe(true);
    expect(readFileSync(other)).toEqual(before);
  },
);
it("changes retention beside an import leftover, a stray file and the lock, and reports the stray file", async () => {
  const backups = join(root, "backups");
  mkdirSync(join(backups, ".import-0123456789abcdef"), { mode: 0o700 });
  writeFileSync(join(backups, "notes.txt"), "notes", { mode: 0o600 });
  writeFileSync(join(backups, ".backup-store.lock"), "{}", { mode: 0o600 });
  mkdirSync(join(backups, "has space"), { mode: 0o700 });
  expect(retainBackupExpiryCeilings(root, 30)).toEqual({ skipped: ["has space", "notes.txt"] });
  rmSync(join(backups, ".backup-store.lock"));
  await withBackupRetentionPolicyChange(root, 60, 10, async () => {});
  expect(
    JSON.parse(readFileSync(join(backups, "original", "manifest.json"), "utf8")).expiresAt,
  ).toBe("2026-08-11T00:00:00.000Z");
});
it("recognises only the import leftover name", () => {
  expect(isBackupImportEntry(".import-0123456789abcdef")).toBe(true);
  for (const name of [
    ".import-0123456789ABCDEF",
    ".import-0123",
    ".import-0123456789abcdef0",
    "import-0123456789abcdef",
  ])
    expect(isBackupImportEntry(name)).toBe(false);
  expect(BACKUP_STORE_MAX_ENTRIES).toBe(530);
});
it("serialises backup effects on one lock file that inventories skip", async () => {
  const order: string[] = [];
  let releaseFirst!: () => void;
  const first = withBackupStoreLock(root, async () => {
    order.push("first");
    await new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    order.push("first done");
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(() => backupPruneInventory(root, 30, new Date())).not.toThrow();
  const second = withBackupStoreLock(root, async () => {
    order.push("second");
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseFirst();
  await Promise.all([first, second]);
  expect(order).toEqual(["first", "first done", "second"]);
});

it("admits a backup below 512 backups and refuses one at 512, counting only backups", () => {
  rmSync(join(root, "backups"), { recursive: true });
  expect(() => assertBackupStoreHasRoom(root)).not.toThrow();
  mkdirSync(join(root, "backups"));
  for (let index = 0; index < 511; index++) mkdirSync(join(root, "backups", `b-${index}`));
  mkdirSync(join(root, "backups", ".import-0123456789abcdef"));
  mkdirSync(join(root, "backups", "has space"));
  writeFileSync(join(root, "backups", ".backup-store.lock.stale-0123"), "");
  writeFileSync(join(root, "backups", "stray-file"), "");
  symlinkSync(join(root, "backups", "b-0"), join(root, "backups", "linked"));
  expect(() => assertBackupStoreHasRoom(root)).not.toThrow();
  mkdirSync(join(root, "backups", "b-511"));
  expect(() => assertBackupStoreHasRoom(root)).toThrow(
    "The backup store already holds 512 backups; prune or delete backups first",
  );
});

it("refuses a backup in a store with more entries than it accounts for, reading no further", () => {
  for (let index = 0; index < BACKUP_STORE_MAX_ENTRIES; index++)
    writeFileSync(join(root, "backups", `stray-${index}`), "");
  expect(() => assertBackupStoreHasRoom(root)).toThrow(
    `The backup store holds more than ${BACKUP_STORE_MAX_ENTRIES} entries; remove what is not a backup first`,
  );
});
