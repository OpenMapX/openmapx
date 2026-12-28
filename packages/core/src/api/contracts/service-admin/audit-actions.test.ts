import { describe, expect, it } from "vitest";
import { AUDIT_ACTION_NAMES, AUDIT_ACTIONS } from "./audit-actions";

describe("audit actions", () => {
  // A later release's restore writes this action into an earlier release's
  // database, whose CHECK must accept it: every later release keeps it.
  it("keeps backup.restored in the audit action list, targeting the system", () => {
    expect(AUDIT_ACTION_NAMES).toContain("backup.restored");
    expect(AUDIT_ACTIONS["backup.restored"]).toEqual({ targetType: "system" });
  });
});
