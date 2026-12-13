import { describe, expect, it } from "vitest";
import { releaseOutcomeBanner } from "../update-banners";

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
      "The update stopped after the database migration. Run `openmapx update finish` on the host to finish it, or `openmapx update revert` to return to 1.0.0 with the backup pre-update-1.",
    );
    expect(
      releaseOutcomeBanner({
        ...base,
        outcome: "partial",
        backupName: "pre-update-1",
        revertRequired: true,
      }),
    ).toBe(
      "The update stopped after the database migration and its revert was interrupted. Run `openmapx update revert` on the host to continue it.",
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
      "The update stopped after the database migration. Run `openmapx update finish` on the host to finish it.",
    );
  });
});
