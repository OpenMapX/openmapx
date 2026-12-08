import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");
const workflowText = readFileSync(resolve(root, ".github/workflows/update-smoke.yml"), "utf8");
const workflow = parse(workflowText) as {
  on: Record<string, unknown>;
  jobs: Record<
    string,
    { "timeout-minutes": number; steps: { run?: string; env?: Record<string, string> }[] }
  >;
};
const script = readFileSync(resolve(root, "scripts/ci/update-smoke.sh"), "utf8");

const lifecycleCases = [
  "migration",
  "failing_migration",
  "slow_migration",
  "unhealthy_after_migration",
  "definition_change",
  "postgres_major",
  "real_previous_release",
];

/** The body of `case_<name>() { … }`, up to the closing brace at the start of a line. */
function caseBody(text: string, name: string): string {
  const start = text.indexOf(`\ncase_${name}() {\n`);
  if (start === -1) throw new Error(`case_${name} is not defined`);
  const end = text.indexOf("\n}\n", start + 1);
  if (end === -1) throw new Error(`case_${name} has no closing brace`);
  return text.slice(start, end);
}

/** The case list the script selects with this environment, without running any case. */
function selectedCases(env: Record<string, string>): string {
  const result = spawnSync(
    "bash",
    [
      "-c",
      'source "$1" >/dev/null && printf "%s" "$cases"',
      "update-smoke",
      "scripts/ci/update-smoke.sh",
    ],
    { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe("update smoke workflow", () => {
  it("runs the lifecycle cases only on scheduled and dispatched runs", () => {
    expect(workflowText).toMatch(
      /UPDATE_SMOKE_LIFECYCLE:\s*\$\{\{\s*\(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) && '1' \|\| ''\s*\}\}/,
    );
  });

  it("keeps the schedule and manual triggers that set the switch", () => {
    expect(workflow.on).toHaveProperty("schedule");
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
    const run = steps.find((step) => step.run === "bash scripts/ci/update-smoke.sh");
    expect(run?.env).toHaveProperty("UPDATE_SMOKE_LIFECYCLE");
  });
});

describe("update smoke script", () => {
  it("defines every lifecycle case behind the switch", () => {
    for (const name of lifecycleCases) expect(script).toContain(`case_${name}()`);
    expect(script).toContain("UPDATE_SMOKE_LIFECYCLE");
  });

  it("selects the lifecycle cases only when the switch is 1", () => {
    expect(selectedCases({})).toBe("happy unhealthy");
    expect(selectedCases({ UPDATE_SMOKE_LIFECYCLE: "" })).toBe("happy unhealthy");
    expect(selectedCases({ UPDATE_SMOKE_LIFECYCLE: "1" })).toBe(
      ["happy", "unhealthy", ...lifecycleCases].join(" "),
    );
    expect(selectedCases({ UPDATE_SMOKE_LIFECYCLE: "1", UPDATE_SMOKE_CASES: "migration" })).toBe(
      "migration",
    );
  });

  it("asserts rolled_back and a settled control status in the unhealthy case", () => {
    const body = caseBody(script, "unhealthy");
    expect(body).toContain("rolled_back");
    expect(body).toContain("control status");
  });

  it("builds a release with one more migration and names it as the manifest's head", () => {
    expect(script).toContain("make_release_with_migration() {");
    expect(script).toMatch(/databaseMigrationHead:/);
    expect(script).toMatch(/sourceSequence:/);
    expect(script).toMatch(/createdAt:/);
    for (const name of [
      "migration",
      "failing_migration",
      "slow_migration",
      "unhealthy_after_migration",
    ])
      expect(caseBody(script, name)).toContain("make_release_with_migration");
    expect(caseBody(script, "slow_migration")).toContain("pg_sleep(360)");
  });

  it("takes the pre-update backup only in the unhealthy-after-migration case", () => {
    expect(caseBody(script, "unhealthy_after_migration")).toMatch(/update_apply [^\n]* backup\b/);
    expect(caseBody(script, "unhealthy_after_migration")).toContain("update revert --yes");
    expect(caseBody(script, "unhealthy_after_migration")).toContain("/update-status");
    for (const name of ["happy", "unhealthy", "migration", "failing_migration", "slow_migration"])
      expect(caseBody(script, name)).not.toMatch(/update_apply [^\n]* backup\b/);
  });

  it("raises the PostgreSQL guard with a derived image that never runs as the service", () => {
    const body = caseBody(script, "postgres_major");
    expect(body).toContain("ENV PG_MAJOR=19");
    expect(body).toContain("engine-data-format:postgis");
  });

  it("skips the published-release case until the stable manifest resolves", () => {
    const body = caseBody(script, "real_previous_release");
    expect(body).toContain("release-manifest:stable");
    expect(body).toMatch(/[Ss]kip/);
  });

  it("is valid bash", () => {
    const result = spawnSync("bash", ["-n", "scripts/ci/update-smoke.sh"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
