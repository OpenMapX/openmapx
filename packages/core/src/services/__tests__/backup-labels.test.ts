import { describe, expect, it } from "vitest";
import {
  BACKUP_LABEL_KEY_MAX_LENGTH,
  BACKUP_LABEL_KEY_PATTERN,
  BACKUP_LABEL_VALUE_PATTERN,
  BACKUP_MAX_LABELS,
  BACKUP_PURPOSES,
  BACKUP_RESERVED_LABELS,
  BACKUP_SCOPES,
  backupLabelsSchema,
  backupPurposeOf,
} from "../backup-labels";

describe("backup labels", () => {
  it("accepts every reserved key, including openmapx.targetRelease", () => {
    expect(
      backupLabelsSchema.parse({
        [BACKUP_RESERVED_LABELS.purpose]: "pre-update",
        [BACKUP_RESERVED_LABELS.job]: "0193a",
        [BACKUP_RESERVED_LABELS.targetRelease]: "v1.4.0",
        [BACKUP_RESERVED_LABELS.generation]: `cfg1_${"a".repeat(43)}`,
        [BACKUP_RESERVED_LABELS.extension]: "maps",
      }),
    ).toBeTruthy();
    expect(BACKUP_LABEL_KEY_MAX_LENGTH).toBe(128);
    expect(BACKUP_MAX_LABELS).toBe(32);
    expect(BACKUP_PURPOSES).toEqual(["manual", "scheduled", "pre-update", "pre-extension-update"]);
    expect(BACKUP_SCOPES).toEqual(["instance", "services"]);
    expect(BACKUP_LABEL_KEY_PATTERN.test("openmapx.targetRelease")).toBe(true);
    expect(BACKUP_LABEL_VALUE_PATTERN.test("v1.4.0")).toBe(true);
  });

  it("accepts up to 32 labels and refuses a 33rd", () => {
    const thirtyTwo = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`a.k${i}`, "v"]));
    expect(Object.keys(backupLabelsSchema.parse(thirtyTwo))).toHaveLength(32);
    expect(() => backupLabelsSchema.parse({ ...thirtyTwo, "a.k32": "v" })).toThrow();
  });

  it.each([
    ["mixed-case non-initial segment", "a.B-c", true],
    ["128-character key", `a.${"b".repeat(126)}`, true],
    ["129-character key", `a.${"b".repeat(127)}`, false],
    ["missing namespace", "purpose", false],
    ["uppercase initial segment", "Openmapx.x", false],
    ["empty trailing segment", "a.", false],
    ["empty leading segment", ".a", false],
    ["empty middle segment", "a..b", false],
  ])("validates label key boundary: %s", (_description, key, valid) => {
    expect(backupLabelsSchema.safeParse({ [key]: "v" }).success).toBe(valid);
  });

  it.each([
    ["space character (0x20)", " ", true],
    ["tilde character (0x7E)", "~", true],
    ["256-character value", "v".repeat(256), true],
    ["257-character value", "v".repeat(257), false],
    ["empty value", "", false],
    ["newline control character", "x\ny", false],
    ["DEL character (0x7F)", "\x7f", false],
    ["non-ASCII value", "café", false],
  ])("validates label value boundary: %s", (_description, value, valid) => {
    expect(backupLabelsSchema.safeParse({ "a.b": value }).success).toBe(valid);
  });

  it("treats an absent or unknown purpose as manual", () => {
    expect(backupPurposeOf({})).toBe("manual");
    expect(backupPurposeOf({ "openmapx.purpose": "weekly" })).toBe("manual");
    expect(backupPurposeOf({ "openmapx.purpose": "pre-update" })).toBe("pre-update");
  });
});
