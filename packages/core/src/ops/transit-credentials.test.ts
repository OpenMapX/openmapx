import { expect, it } from "vitest";
import { authorizeOpsOperation } from "./contract";

it("denies fresh execution of the retired remote file generator for every caller role", () => {
  expect(authorizeOpsOperation("api", "data.generateApiKeys")).toBe(false);
  expect(authorizeOpsOperation("data-manager", "data.generateApiKeys")).toBe(false);
});
