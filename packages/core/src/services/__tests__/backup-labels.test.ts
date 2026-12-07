import { describe, expect, it } from "vitest";
import {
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
    expect(BACKUP_MAX_LABELS).toBe(32);
    expect(BACKUP_PURPOSES).toEqual(["manual", "scheduled", "pre-update", "pre-extension-update"]);
    expect(BACKUP_SCOPES).toEqual(["instance", "services"]);
    expect(BACKUP_LABEL_KEY_PATTERN.test("openmapx.targetRelease")).toBe(true);
    expect(BACKUP_LABEL_VALUE_PATTERN.test("v1.4.0")).toBe(true);
  });

  it("refuses a key without a namespace, a 33rd label, an empty and a non-printable value", () => {
    expect(() => backupLabelsSchema.parse({ purpose: "x" })).toThrow();
    expect(() =>
      backupLabelsSchema.parse(
        Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`a.k${i}`, "v"])),
      ),
    ).toThrow();
    expect(() => backupLabelsSchema.parse({ "a.b": "" })).toThrow();
    expect(() => backupLabelsSchema.parse({ "a.b": "x\ny" })).toThrow();
  });

  it("treats an absent or unknown purpose as manual", () => {
    expect(backupPurposeOf({})).toBe("manual");
    expect(backupPurposeOf({ "openmapx.purpose": "weekly" })).toBe("manual");
    expect(backupPurposeOf({ "openmapx.purpose": "pre-update" })).toBe("pre-update");
  });
});
