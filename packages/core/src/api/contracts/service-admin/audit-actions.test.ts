import { describe, expect, it } from "vitest";
import { AUDIT_ACTION_NAMES, AUDIT_ACTIONS } from "./audit-actions";

describe("audit actions", () => {
  it("omits release pin clearing", () => {
    expect(AUDIT_ACTION_NAMES).not.toContain("release.clear");
  });

  it("omits the retired request to restore a live backup in Admin", () => {
    expect(AUDIT_ACTION_NAMES).not.toContain("backup.restore");
  });

  // A later release's restore writes this action into an earlier release's
  // database, whose CHECK must accept it: every later release keeps it.
  it("keeps backup.restored in the audit action list, targeting the system", () => {
    expect(AUDIT_ACTION_NAMES).toContain("backup.restored");
    expect(AUDIT_ACTIONS["backup.restored"]).toEqual({ targetType: "system" });
  });
});
