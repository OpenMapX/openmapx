import { diagnosticCheckDocumentSchema } from "@openmapx/core/ops";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerCheckCommand } from "../src/commands/check";
import { CheckFactsError, gatherCheckFacts } from "../src/lib/check-facts";
import type { CheckFacts } from "../src/lib/check-results";
import { log } from "../src/lib/output";

vi.mock("../src/lib/check-facts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/check-facts")>()),
  gatherCheckFacts: vi.fn(),
}));

const facts: CheckFacts = {
  envProblem: null,
  envPermissionWarning: "infra/docker/.env is mode 0644 — readable beyond its owner.",
  stateErrors: ["bad state"],
  serviceFileReport: [{ level: "info", message: "Service file overrides in use." }],
  integrationWarnings: [],
  userProblems: [],
  rows: [
    { Service: "valhalla", State: "running", Health: "unhealthy" },
    { Service: "web", State: "exited" },
    { Service: "api", State: "running", Health: "healthy" },
  ],
  probes: new Map(),
  storage: null,
  logDrivers: new Map(),
  containerLoggingValue: null,
};

let stdout: string[];

beforeEach(() => {
  stdout = [];
  // console.log and a direct write both reach stdout.
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...args) => {
    stdout.push(`${args.map(String).join(" ")}\n`);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit:${code}`);
  });
  vi.mocked(gatherCheckFacts).mockImplementation(async () => {
    log.info("information");
    log.ok("fine");
    log.dim("details");
    return facts;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function runCli(args: string[]): Promise<{ stdout: string; exitCode: number }> {
  const program = new Command();
  registerCheckCommand(program);
  try {
    await program.parseAsync(args, { from: "user" });
    return { stdout: stdout.join(""), exitCode: 0 };
  } catch (error) {
    const match = /^exit:(\d+)$/.exec((error as Error).message);
    if (!match) throw error;
    return { stdout: stdout.join(""), exitCode: Number(match[1]) };
  }
}

it("writes exactly one stdout line that parses, whatever else the command logs", async () => {
  const { stdout, exitCode } = await runCli(["check", "--json"]);
  const lines = stdout.split("\n").filter((line) => line.trim() !== "");
  expect(lines).toHaveLength(1);
  const document = diagnosticCheckDocumentSchema.parse(JSON.parse(lines[0] ?? ""));
  expect(document.checks.map((c) => c.id)).toContain("deployment.state");
  expect(document.checks.find((c) => c.id === "service.health:valhalla")?.status).toBe("fail");
  // The result is in the document, not in the exit code.
  expect(exitCode).toBe(0);
  // The problems reach stderr, the operations agent's log; information does not.
  const stderr = vi.mocked(console.error).mock.calls.flat().map(String).join("\n");
  expect(stderr).toContain("bad state");
  expect(stderr).toContain("readable beyond its owner");
  expect(stderr).not.toContain("Service file overrides in use");
  expect(stderr).toContain("✗ service.health:valhalla: unhealthy");
  expect(stderr).toContain("⚠ service.state:web: exited");
  expect(stderr).not.toContain("service.state:api");
  expect(stderr).not.toContain("service.health:api");
});

it("exits 2 with nothing on stdout when the containers cannot be listed", async () => {
  vi.mocked(gatherCheckFacts).mockRejectedValue(
    new CheckFactsError("docker compose ps failed", 1, {
      envProblem: null,
      envPermissionWarning: null,
      stateErrors: [],
      serviceFileReport: [],
      integrationWarnings: [],
    }),
  );
  const { stdout, exitCode } = await runCli(["check", "--json"]);
  expect(stdout).toBe("");
  expect(exitCode).toBe(2);
});

it("keeps today's exit code for the table", async () => {
  vi.mocked(gatherCheckFacts).mockResolvedValue(facts);
  const { stdout, exitCode } = await runCli(["check", "--no-probe"]);
  expect(stdout).toContain("valhalla");
  expect(exitCode).toBe(1);
});
