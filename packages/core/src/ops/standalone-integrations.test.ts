import { describe, expect, it } from "vitest";
import { standaloneInventoryEntrySchema } from "./standalone-integrations";

const digest = "a".repeat(64);

describe("the retired standalone integration installer", () => {
  it("keeps the inventory entry that admin listings and migrations report", () => {
    const entry = {
      integrationId: "fixture",
      version: "1.0.0",
      contentDigest: digest,
      denialReason: null,
      ownership: "standalone",
      extensionId: null,
      provenance: "artifact",
      removable: true,
    };
    expect(standaloneInventoryEntrySchema.parse(entry)).toEqual(entry);
  });
});
