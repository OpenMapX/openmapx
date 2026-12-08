import type { MaintenanceRecord } from "@openmapx/core/ops";
import { describe, expect, it } from "vitest";
import { releaseMaintenanceOutcome, releaseOutcomeBanner } from "../update-banners";

const base = {
  fromRelease: "1.0.0",
  toRelease: "1.1.0",
  failedService: null,
  reason: null,
  backupName: null,
  backupCreatedAt: null,
};

describe("update banners", () => {
  it("words every outcome for the admin", () => {
    expect(
      releaseOutcomeBanner({
        ...base,
        outcome: "partial",
        failedService: "api",
        backupName: "pre-update-1",
      }),
    ).toBe(
      "The update stopped after the database migration. Finish it, or return to 1.0.0 with the backup pre-update-1.",
    );
    expect(releaseOutcomeBanner({ ...base, outcome: "committed" })).toBe("Updated to 1.1.0.");
    expect(releaseOutcomeBanner({ ...base, outcome: "contained", reason: "no space left" })).toBe(
      "The update did not change any service: no space left. 1.0.0 is still running.",
    );
    expect(releaseOutcomeBanner({ ...base, outcome: "rolled_back", failedService: "web" })).toBe(
      "The update failed at web; 1.0.0 was restored automatically.",
    );
    expect(releaseOutcomeBanner({ ...base, outcome: "unknown" })).toBe(
      "The update's outcome is unknown. Run `openmapx update status` on the host.",
    );
    expect(
      releaseOutcomeBanner({
        ...base,
        outcome: "reverted",
        backupCreatedAt: "2026-12-01T05:00:00.000Z",
      }),
    ).toBe("1.0.0 was restored from the backup of 2026-12-01T05:00:00.000Z.");
  });

  it("leaves out what is not known", () => {
    expect(releaseOutcomeBanner({ ...base, outcome: "contained" })).toBe(
      "The update did not change any service. 1.0.0 is still running.",
    );
    expect(releaseOutcomeBanner({ ...base, outcome: "rolled_back" })).toBe(
      "The update failed; 1.0.0 was restored automatically.",
    );
    expect(releaseOutcomeBanner({ ...base, outcome: "partial" })).toBe(
      "The update stopped after the database migration. Finish it.",
    );
  });
});

const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const committedRevisionId = `cfg1_${"n".repeat(43)}`;
function settled(
  release: Partial<NonNullable<MaintenanceRecord["release"]>> | null,
  record: Partial<MaintenanceRecord> = {},
): MaintenanceRecord {
  return {
    state: "settled",
    generation: "committed",
    appliedRevisionId: committedRevisionId,
    release:
      release === null
        ? null
        : {
            updateId,
            attemptId: null,
            attemptNumber: 1,
            containerId: null,
            resolveAttempts: 0,
            outcome: "committed",
            committedRevisionId,
            failedService: null,
            message: null,
            hardlinks: "unchanged",
            ...release,
          },
    ...record,
  } as MaintenanceRecord;
}

describe("the outcome of a settled release maintenance", () => {
  it("records the helper's revision for an applied update and none otherwise", () => {
    expect(releaseMaintenanceOutcome(settled({}))).toMatchObject({
      updateId,
      outcome: "committed",
      revisionId: committedRevisionId,
    });
    expect(releaseMaintenanceOutcome(settled({ outcome: "partial" }))).toMatchObject({
      outcome: "partial",
      revisionId: committedRevisionId,
    });
    for (const outcome of ["contained", "rolled_back", "unknown"] as const)
      expect(
        releaseMaintenanceOutcome(
          settled(
            { outcome, committedRevisionId: null },
            {
              generation: outcome === "unknown" ? "unknown" : "not_committed",
              appliedRevisionId: null,
            },
          ),
        ),
      ).toMatchObject({ updateId, outcome, revisionId: null });
  });

  it("reads a maintenance that never launched its helper as contained, without an update", () => {
    expect(
      releaseMaintenanceOutcome(
        settled(null, { generation: "not_committed", appliedRevisionId: null }),
      ),
    ).toEqual({
      updateId: null,
      outcome: "contained",
      revisionId: null,
      failedService: null,
      message: null,
    });
  });

  it("carries the refusal of a launch refused before it started", () => {
    expect(
      releaseMaintenanceOutcome(
        settled(null, {
          generation: "not_committed",
          appliedRevisionId: null,
          releaseRefusal: "1.1.0 cannot be applied by the running release's updater.",
        }),
      ),
    ).toMatchObject({
      updateId: null,
      outcome: "contained",
      refusal: "1.1.0 cannot be applied by the running release's updater.",
    });
  });

  it("refuses a record that is not settled or contradicts itself", () => {
    expect(releaseMaintenanceOutcome(settled({}, { state: "settling" }))).toBeNull();
    expect(releaseMaintenanceOutcome(settled({ outcome: null }))).toBeNull();
    expect(
      releaseMaintenanceOutcome(settled({}, { appliedRevisionId: `cfg1_${"o".repeat(43)}` })),
    ).toBeNull();
  });
});
