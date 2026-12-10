import { expect, it, vi } from "vitest";

vi.mock("@openmapx/core/ops", async (importOriginal) => {
  const original = await importOriginal<typeof import("@openmapx/core/ops")>();
  return { ...original, diagnosticCheckSchema: undefined };
});

it("imports the check helpers without constructing a schema", async () => {
  const helpers = await import("./check-results");
  expect(helpers.checkExitCode([])).toBe(0);
});
