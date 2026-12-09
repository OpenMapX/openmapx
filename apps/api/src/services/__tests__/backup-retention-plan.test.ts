import type { services } from "@openmapx/core/server";
import { describe, expect, it } from "vitest";
import {
  PRE_EXTENSION_UPDATE_KEEP_PER_EXTENSION,
  PRE_UPDATE_KEEP,
  planLocalCountRetention,
  type RetentionCandidate,
} from "../backup-retention-plan";

const b = (
  name: string,
  purpose: services.BackupPurpose,
  day: number,
  extensionId: string | null = null,
): RetentionCandidate => ({
  name,
  createdAt: `2026-12-${String(day).padStart(2, "0")}T04:00:00.000Z`,
  purpose,
  extensionId,
  corrupt: false,
});

describe("planLocalCountRetention", () => {
  it("keeps two of each update purpose", () => {
    expect(PRE_UPDATE_KEEP).toBe(2);
    expect(PRE_EXTENSION_UPDATE_KEEP_PER_EXTENSION).toBe(2);
  });

  it("keeps the newest scheduled backups and never deletes manual ones", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 2,
        openUpdateBackupId: null,
        backups: [
          b("s1", "scheduled", 1),
          b("s2", "scheduled", 2),
          b("s3", "scheduled", 3),
          b("m1", "manual", 1),
        ],
      }),
    ).toEqual(["s1"]);
  });

  it("keeps two pre-update backups and the one an open update names", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 3,
        openUpdateBackupId: "pre-update-a",
        backups: [
          b("pre-update-a", "pre-update", 1),
          b("pre-update-b", "pre-update", 2),
          b("pre-update-c", "pre-update", 3),
          b("pre-update-d", "pre-update", 4),
        ],
      }),
    ).toEqual(["pre-update-b"]);
  });

  it("keeps two pre-extension-update backups per extension", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 3,
        openUpdateBackupId: null,
        backups: [
          b("x1", "pre-extension-update", 1, "a"),
          b("x2", "pre-extension-update", 2, "a"),
          b("x3", "pre-extension-update", 3, "a"),
          b("y1", "pre-extension-update", 1, "b"),
        ],
      }),
    ).toEqual(["x1"]);
  });

  it("groups pre-extension-update backups without an extension as one extension", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 3,
        openUpdateBackupId: null,
        backups: [
          b("n1", "pre-extension-update", 1),
          b("n2", "pre-extension-update", 2),
          b("n3", "pre-extension-update", 3, ""),
          b("x1", "pre-extension-update", 1, "a"),
        ],
      }),
    ).toEqual(["n1"]);
  });

  it("ignores corrupt entries", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 1,
        openUpdateBackupId: null,
        backups: [{ ...b("s1", "scheduled", 1), corrupt: true }, b("s2", "scheduled", 2)],
      }),
    ).toEqual([]);
  });

  it("does not count corrupt entries towards what is kept", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 1,
        openUpdateBackupId: null,
        backups: [
          b("s1", "scheduled", 1),
          b("s2", "scheduled", 2),
          { ...b("s3", "scheduled", 3), corrupt: true },
        ],
      }),
    ).toEqual(["s1"]);
  });

  it("orders ties on the creation time by name and returns the oldest first", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 1,
        openUpdateBackupId: null,
        backups: [
          b("s-c", "scheduled", 1),
          b("s-a", "scheduled", 1),
          b("s-b", "scheduled", 1),
          b("p1", "pre-update", 1),
          b("p2", "pre-update", 2),
          b("p0", "pre-update", 3),
        ],
      }),
    ).toEqual(["p1", "s-a", "s-b"]);
  });

  it("does not delete the backup an open update names even when it is not a pre-update backup", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 1,
        openUpdateBackupId: "s1",
        backups: [b("s1", "scheduled", 1), b("s2", "scheduled", 2), b("s3", "scheduled", 3)],
      }),
    ).toEqual(["s2"]);
  });

  it("neither counts nor deletes an entry whose creation time cannot be read", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 1,
        openUpdateBackupId: null,
        backups: [
          { ...b("s0", "scheduled", 1), createdAt: "not a time" },
          b("s1", "scheduled", 2),
          b("s2", "scheduled", 3),
        ],
      }),
    ).toEqual(["s1"]);
  });

  it.each([0, -1, -5, Number.NaN, 1.5, Number.POSITIVE_INFINITY])(
    "deletes no scheduled backup when the count to keep is %s",
    (keepLocal) => {
      expect(
        planLocalCountRetention({
          keepLocal,
          openUpdateBackupId: null,
          backups: [
            b("s1", "scheduled", 1),
            b("s2", "scheduled", 2),
            b("p1", "pre-update", 1),
            b("p2", "pre-update", 2),
            b("p3", "pre-update", 3),
          ],
        }),
      ).toEqual(["p1"]);
    },
  );

  it("deletes nothing when every purpose is within its count", () => {
    expect(
      planLocalCountRetention({
        keepLocal: 3,
        openUpdateBackupId: null,
        backups: [b("s1", "scheduled", 1), b("p1", "pre-update", 1), b("m1", "manual", 1)],
      }),
    ).toEqual([]);
  });
});
