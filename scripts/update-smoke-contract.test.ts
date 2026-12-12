import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");
const workflowText = readFileSync(resolve(root, ".github/workflows/update-smoke.yml"), "utf8");
interface WorkflowStep {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  "timeout-minutes"?: number;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface WorkflowJob {
  if?: string;
  "timeout-minutes": number;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: { include?: { shard: string; cases: string }[] };
  };
  steps: WorkflowStep[];
}
const workflow = parse(workflowText) as {
  on: Record<string, unknown>;
  jobs: Record<string, WorkflowJob>;
};
const script = readFileSync(resolve(root, "scripts/ci/update-smoke.sh"), "utf8");

it("cleans up after an update failure and returns the original status", () => {
  const result = spawnSync(
    "bash",
    [
      "-c",
      `
    source scripts/ci/update-smoke.sh
    dump_diagnostics() { :; }
    stop_registry_forwarder() { :; }
    stop_loopback_registry() { :; }
    docker() { :; }
    print_diagnostics() { :; }
    reset_project() { echo cleaned; }
    trap update_exit EXIT
    exit 7
  `,
    ],
    { cwd: root, encoding: "utf8" },
  );
  expect(result.status).toBe(7);
  expect(result.stdout).toContain("cleaned");
});

const lifecycleCases = [
  "migration",
  "failing_migration",
  "slow_migration",
  "unhealthy_after_migration",
  "definition_change",
  "postgres_major",
  "real_previous_release",
];

/** The body of `<name>() { … }`, up to the closing brace at the start of a line. */
function functionBody(text: string, name: string): string {
  const start = text.indexOf(`\n${name}() {\n`);
  if (start === -1) throw new Error(`${name} is not defined`);
  const end = text.indexOf("\n}\n", start + 1);
  if (end === -1) throw new Error(`${name} has no closing brace`);
  return text.slice(start, end);
}

/** The body of `case_<name>() { … }`. */
function caseBody(text: string, name: string): string {
  return functionBody(text, `case_${name}`);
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

/** A GitHub Actions expression as the workflow writes it. */
const expression = (body: string) => `$\{{ ${body} }}`;
const smokeRun = (job: WorkflowJob | undefined) =>
  job?.steps.find((step) => step.run === "bash scripts/ci/update-smoke.sh");
const diagnosticsUpload = (job: WorkflowJob | undefined) =>
  job?.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));

describe("update smoke workflow", () => {
  it("runs the lifecycle cases only on scheduled and dispatched runs", () => {
    expect(workflowText).toMatch(
      /UPDATE_SMOKE_LIFECYCLE:\s*\$\{\{\s*\(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) && '1' \|\| ''\s*\}\}/,
    );
  });

  it("keeps the schedule and manual triggers that set the switch", () => {
    expect(workflow.on).toHaveProperty("schedule");
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(smokeRun(workflow.jobs["update-smoke-lifecycle"])?.env).toHaveProperty(
      "UPDATE_SMOKE_LIFECYCLE",
    );
  });

  it("keeps the pull-request job on the default cases", () => {
    const job = workflow.jobs["update-smoke"];
    expect(job?.if).toBeUndefined();
    expect(job?.["timeout-minutes"]).toBe(90);
    expect(smokeRun(job)?.env).not.toHaveProperty("UPDATE_SMOKE_LIFECYCLE");
    expect(smokeRun(job)?.env).not.toHaveProperty("UPDATE_SMOKE_CASES");
  });

  it("splits the lifecycle cases into two shards of their own job", () => {
    const job = workflow.jobs["update-smoke-lifecycle"];
    expect(job?.if).toBe(
      "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
    );
    expect(job?.strategy?.["fail-fast"]).toBe(false);
    const shards = job?.strategy?.matrix?.include ?? [];
    expect(shards.map((shard) => shard.shard)).toEqual(["migrations", "engines"]);
    expect(shards.flatMap((shard) => shard.cases.split(" "))).toEqual(lifecycleCases);
    expect(shards[0]?.cases.split(" ")).toEqual([
      "migration",
      "failing_migration",
      "slow_migration",
      "unhealthy_after_migration",
    ]);
    const run = smokeRun(job);
    expect(run?.env?.UPDATE_SMOKE_CASES).toBe(expression("matrix.cases"));
    expect(run?.env?.UPDATE_SMOKE_LIFECYCLE).toBe(
      expression(
        "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && '1' || ''",
      ),
    );
    expect(run?.["timeout-minutes"]).toBe(80);
    expect(job?.["timeout-minutes"]).toBeGreaterThan(80);
  });

  it("keeps each shard's diagnostics when it fails or is cancelled", () => {
    const upload = diagnosticsUpload(workflow.jobs["update-smoke-lifecycle"]);
    expect(upload?.if).toBe("failure() || cancelled()");
    expect(upload?.with?.name).toBe(`update-smoke-diagnostics-${expression("matrix.shard")}`);
    expect(diagnosticsUpload(workflow.jobs["update-smoke"])?.with?.name).toBe(
      "update-smoke-diagnostics",
    );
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
    expect(body).toContain('service_containers postgis | head -1)" == "$postgis_container_before"');
    expect(body).toMatch(/assert_engine_image_only_probed "\$since"/);
    const check = functionBody(script, "assert_engine_image_only_probed");
    expect(check).toContain("docker events");
    expect(check).toContain("event=start");
    expect(check).toContain('index .Actor.Attributes "openmapx.engine-probe"');
    expect(check).toContain('index .Actor.Attributes "com.docker.compose.service"');
    expect(check).toContain('"$engine_id"');
  });

  it("requires the migrator to have applied and failed this migration in the helper's output", () => {
    const body = caseBody(script, "failing_migration");
    expect(body).toContain('"$work"/helper-failing-migration-*.log');
    expect(body).toContain('grep -qsF "9000_update_smoke_failing_migration"');
    expect(body).toContain('grep -qsF "Database migration failed"');
    expect(body.indexOf("helper-failing-migration-")).toBeLessThan(
      body.indexOf("assert_last_update_outcome contained"),
    );
  });

  it("stops waiting for the open outcome once the update closed otherwise or its CLI ended", () => {
    const wait = functionBody(script, "await_open_update_outcome");
    expect(wait).toContain('grep -qF ", ended "');
    expect(wait).toContain("kill -0");
    expect(caseBody(script, "unhealthy_after_migration")).toMatch(
      /await_open_update_outcome partial 1500 "\$apply"/,
    );
  });

  it.each([
    ["1", "no such manifest: ghcr.io/openmapx/release-manifest:stable", 0],
    ["", "no such manifest: ghcr.io/openmapx/release-manifest:stable", 1],
    ["1", "manifest unknown", 0],
    [
      "1",
      "credential helper not found\nno such manifest: ghcr.io/openmapx/release-manifest:stable",
      1,
    ],
    ["1", "manifest unknown: permission denied", 1],
    ["1", "no such manifest: other", 1],
  ])("limits stable skips to prelaunch (%s, %s)", (flag, message, status) => {
    const result = spawnSync(
      "bash",
      [
        "-c",
        `
      source scripts/ci/update-smoke.sh
      docker() { echo "$MESSAGE" >&2; return 1; }
      case_real_previous_release
    `,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, MESSAGE: message, UPDATE_SMOKE_PRELAUNCH: flag },
      },
    );
    expect(result.status).toBe(status);
    expect(result.stdout.includes("::notice")).toBe(status === 0);
  });

  it("reads the update status through a launcher the installed ops-agent image prints", () => {
    expect(caseBody(script, "definition_change")).toContain(
      "assert_launcher_update_status committed",
    );
    const check = functionBody(script, "assert_launcher_update_status");
    expect(check).toContain("configuration/current/cli-image");
    expect(check).toContain(
      'docker run --rm --entrypoint /sbin/tini "$image" -- node /app/apps/ops-agent/dist/cli.mjs',
    );
    expect(check).toContain('launcher print --image "$image"');
    expect(check).toContain('"$launcher" update status');
  });

  describe("an update refused for a running backup job", () => {
    /**
     * Runs update_apply with fakes for the CLI and the API: each attempt
     * writes the next of `logs` and exits with the next of `codes`. Prints the
     * attempts and the calls the fakes saw, then the status. The backup job
     * reads as `jobStatus` (default succeeded); `command` replaces the call.
     */
    function applyWith(fake: {
      codes: number[];
      logs: string[];
      activeJobs: unknown[];
      jobStatus?: string;
      command?: string;
    }) {
      const work = mkdtempSync(join(tmpdir(), "update-smoke-"));
      try {
        const result = spawnSync(
          "bash",
          [
            "-c",
            `source "$1" >/dev/null
             set +e
             work="$2"
             attempt=0
             prepare_agent_registry_access() { :; }
             follow_helpers() { :; }
             fail() { echo "fail: $*"; exit 1; }
             update_apply_once() {
               local codes=($CODES) logs
               IFS='|' read -r -a logs <<<"$LOGS"
               printf '%s\\n' "\${logs[$attempt]}" >"$work/update-$1.log"
               echo "attempt $((attempt + 1)) $*"
               attempt=$((attempt + 1))
               return "\${codes[$((attempt - 1))]}"
             }
             admin_api() {
               echo "$1 $2" >>"$work/api-calls"
               case "$2" in
                 "/api/admin/jobs?status=active&limit=200") printf '%s' "$ACTIVE" ;;
                 "/api/admin/jobs/job-backup?source=application") printf '{"status":"%s"}' "$JOB_STATUS" ;;
                 *) return 22 ;;
               esac
             }
             $COMMAND
             echo "status $?"`,
            "update-smoke",
            "scripts/ci/update-smoke.sh",
            work,
          ],
          {
            cwd: root,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH ?? "",
              CODES: fake.codes.join(" "),
              LOGS: fake.logs.join("|"),
              ACTIVE: JSON.stringify({ jobs: fake.activeJobs, total: fake.activeJobs.length }),
              JOB_STATUS: fake.jobStatus ?? "succeeded",
              COMMAND: fake.command ?? "update_apply case-name release-id digest",
            },
          },
        );
        const calls = join(work, "api-calls");
        return {
          stdout: result.stdout,
          apiCalls: existsSync(calls) ? readFileSync(calls, "utf8") : "",
        };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }

    const conflict = "✗ Administrative API returned HTTP 409";
    const backupJob = {
      id: "job-backup",
      type: "backup.schedule.run",
      status: "running",
      source: "application",
    };

    it("finds the backup job behind another active job", () => {
      const { stdout } = applyWith({
        codes: [1, 0],
        logs: [conflict, "done"],
        activeJobs: [
          { id: "job-sync", type: "transit.sync", status: "running", source: "data-manager" },
          { id: "job-other", type: "backup.verify.run", status: "running", source: "data-manager" },
          backupJob,
        ],
      });
      expect(stdout).toContain("backup job job-backup");
      expect(stdout).toContain("attempt 2");
      expect(stdout).toContain("status 0");
    });

    it("fails when the backup job has not ended within the wait", () => {
      const { stdout, apiCalls } = applyWith({
        codes: [],
        logs: [],
        activeJobs: [],
        jobStatus: "running",
        command: "wait_for_backup_job job-backup 0",
      });
      expect(stdout).toContain(
        "fail: backup job job-backup has not ended within the wait (last status: running)",
      );
      expect(stdout).not.toContain("status ");
      expect(apiCalls).toContain("GET /api/admin/jobs/job-backup?source=application");
    });

    it("waits for the backup job and applies the update once more", () => {
      const { stdout, apiCalls } = applyWith({
        codes: [1, 0],
        logs: [conflict, "done"],
        activeJobs: [backupJob],
      });
      expect(stdout).toContain("attempt 1 case-name release-id digest --no-backup");
      expect(stdout).toContain("attempt 2 case-name release-id digest --no-backup");
      expect(stdout).toContain("status 0");
      expect(apiCalls).toContain("GET /api/admin/jobs/job-backup?source=application");
    });

    it("applies only once more when the second attempt is refused too", () => {
      const { stdout } = applyWith({
        codes: [1, 1, 0],
        logs: [conflict, conflict, "done"],
        activeJobs: [backupJob],
      });
      expect(stdout).toContain("attempt 2");
      expect(stdout).not.toContain("attempt 3");
      expect(stdout).toContain("status 1");
    });

    it("fails a 409 without a running backup job as before", () => {
      const { stdout } = applyWith({
        codes: [1, 0],
        logs: [conflict, "done"],
        activeJobs: [{ id: "job-update", type: "system.update", status: "running" }],
      });
      expect(stdout).not.toContain("attempt 2");
      expect(stdout).toContain("status 1");
    });

    it("fails another refusal as before, even while a backup job runs", () => {
      const { stdout, apiCalls } = applyWith({
        codes: [1, 0],
        logs: ["✗ Administrative API returned HTTP 422", "done"],
        activeJobs: [backupJob],
      });
      expect(stdout).not.toContain("attempt 2");
      expect(stdout).toContain("status 1");
      expect(apiCalls).toBe("");
    });
  });

  it("is valid bash", () => {
    const result = spawnSync("bash", ["-n", "scripts/ci/update-smoke.sh"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
