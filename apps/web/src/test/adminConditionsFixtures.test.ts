import { type AdminOperation, conditionsAdminOperations } from "@openmapx/core/api-contracts";
import { describe, expect, it } from "vitest";
import {
  CONDITIONS_STATES,
  conditionsFixture,
  conditionsState,
} from "../../e2e/admin-conditions-fixtures.mts";

/** A path of each operation the page asks the fixture server for. */
const PATHS: Partial<Record<keyof typeof conditionsAdminOperations, string>> = {
  getConditionsAdministration: "",
  getConditionsStatus: "/status",
  listConditionsFeeds: "/feeds",
  getConditionsFeed: "/feeds/nl-ndw-events",
  getConditionsFeedEndpoints: "/feeds/nl-ndw-events/endpoints",
  exportConditionsConfiguration: "/configuration",
  getConditionsCosts: "/costs",
  listConditionsAccounts: "/accounts",
  listConditionsDecisions: "/decisions",
  getConditionsRollback: "/release/rollback",
  previewConditionsChange: "/preview",
  applyConditionsChange: "/apply",
  getConditionsAttempt: `/attempts/${"a".repeat(64)}`,
};

describe("OpenConditions journey fixtures", () => {
  it.each(CONDITIONS_STATES)("renders %s with contract-valid answers", (state) => {
    for (const [name, path] of Object.entries(PATHS)) {
      const operation: AdminOperation =
        conditionsAdminOperations[name as keyof typeof conditionsAdminOperations];
      const answer = conditionsFixture(state, `/api/admin/conditions${path}`, operation.method);
      const contract = operation.responses[answer?.status ?? 200];
      if (!answer || contract?.kind !== "json") throw new Error(`${name} has no fixture`);
      expect(() => contract.schema.parse(answer.body), name).not.toThrow();
    }
  });

  it("leaves other paths alone and refuses an unknown state", () => {
    expect(conditionsFixture("normal", "/api/admin/conditionsx", "GET")).toBeUndefined();
    expect(() => conditionsState("nope")).toThrow("FIXTURE_CONDITIONS_STATE must be one of");
  });
});
