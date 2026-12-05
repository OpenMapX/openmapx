import { resolve } from "node:path";
import { readConfig } from "@changesets/config";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

describe("repository Changesets configuration", () => {
  // Every Changesets command parses this against the workspace, so an invalid
  // dependency tree blocks versioning, qualification and publication alike.
  it("parses against the real workspace without errors", async () => {
    const result = await readConfig(root);
    expect(result.errors).toBeUndefined();
  });
});
