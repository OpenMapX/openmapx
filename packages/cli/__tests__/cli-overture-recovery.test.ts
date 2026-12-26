/** CLI delegation only; DTO mocks provide no execution/host authority. */
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";

const step = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/data-execution", async (original) => ({
  ...(await original<typeof import("../src/lib/data-execution")>()),
  runCliDataStep: step,
}));

import { registerDataCommands } from "../src/commands/data";

const overtureCommands = [
  "overture-sync",
  "overture-pull",
  "overture-ingest",
  "overture-conflate",
  "overture-extract",
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
it.each(["overture-pull", "overture-ingest", "overture-extract"] as const)(
  "routes %s through the original durable data-step owner",
  async (kind) => {
    step.mockResolvedValue({ id: "synthetic-observer-dto" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("unexpected fetch"));
    const app = new Command();
    app.exitOverride();
    registerDataCommands(app);
    await app.parseAsync(["data", kind, "europe/germany"], { from: "user" });
    expect(step).toHaveBeenCalledTimes(1);
    expect(step.mock.calls[0]?.[0]).toEqual({ kind, region: "europe/germany" });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(overtureCommands)("runs %s for the configured region", async (kind) => {
  vi.stubEnv("OPENMAPX_REGION", "europe/monaco");
  step.mockResolvedValue({ id: "synthetic-observer-dto" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const app = new Command();
  registerDataCommands(app);
  await app.parseAsync(["data", kind], { from: "user" });
  expect(step.mock.calls[0]?.[0]).toMatchObject({ kind, region: "europe/monaco" });
});

it.each(overtureCommands)("stops %s when no region is given or configured", async (kind) => {
  vi.stubEnv("OPENMAPX_REGION", "");
  const output: unknown[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => output.push(line));
  vi.spyOn(console, "error").mockImplementation((line) => output.push(line));
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
  const app = new Command();
  registerDataCommands(app);
  await app.parseAsync(["data", kind], { from: "user" });
  expect(step).not.toHaveBeenCalled();
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(output.join("\n")).toContain(`${kind} failed: region required`);
  expect(output.join("\n")).not.toContain("is data-manager running?");
});
