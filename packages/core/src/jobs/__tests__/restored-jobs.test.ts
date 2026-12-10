import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { failRestoredJobsSql, RESTORED_JOB_FAILURE_REASON } from "../restored-jobs";
import { PINNED_RESTORE_REPLAY_COLUMNS, unpinnedColumns } from "./restore-replay-columns";

const listing = join(import.meta.dirname, "fixtures", "restore-replay-columns-v1.json");
const baselineSnapshot = resolve(
  import.meta.dirname,
  "../../../../../apps/api/src/db/migrations/meta/0000_snapshot.json",
);

describe("restored job cleanup", () => {
  it("fails open jobs with the restore's reason", () => {
    expect(failRestoredJobsSql()).toContain(`error = '${RESTORED_JOB_FAILURE_REASON}'`);
    expect(failRestoredJobsSql()).toMatch(/^BEGIN;\n[\s\S]*\nCOMMIT;\n$/);
  });

  it("touches only the pinned columns", () => {
    expect(unpinnedColumns(failRestoredJobsSql())).toEqual([]);
  });
});

describe("restore replay column listing", () => {
  // Every later release must read this listing as it is: a later release's
  // restore runs the replay against this release's schema. The file is never
  // edited; a release that needs more columns adds a new listing.
  it("is the frozen first listing", () => {
    expect(createHash("sha256").update(readFileSync(listing)).digest("hex")).toBe(
      "1daa19b03de6385d41190f0468e733979e5546a3f4fff78892788655f804eaf4",
    );
  });

  it("names only columns of the baseline schema", () => {
    const snapshot = JSON.parse(readFileSync(baselineSnapshot, "utf8")) as {
      tables: Record<string, { columns: Record<string, unknown> }>;
    };
    const missing = PINNED_RESTORE_REPLAY_COLUMNS.filter((entry) => {
      const dot = entry.lastIndexOf(".");
      const table = entry.slice(0, dot);
      const qualified = table.includes(".") ? table : `public.${table}`;
      return !snapshot.tables[qualified]?.columns[entry.slice(dot + 1)];
    });
    expect(missing).toEqual([]);
  });

  it("reports a column outside the listing", () => {
    expect(
      unpinnedColumns("UPDATE admin_job SET status = 'failed', payload = '{}' WHERE id = $1;"),
    ).toEqual(["?.payload", "?.id"]);
    expect(unpinnedColumns('DELETE FROM "user" u WHERE u.email = $1;')).toEqual(["user.email"]);
  });
});
