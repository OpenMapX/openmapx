import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { RESTORE_REPLAY_PENDING_MESSAGE } from "../packages/core/src/jobs/restore-replay-marker";

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

interface WorkflowStep {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
}
interface WorkflowJob {
  needs?: string | string[];
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  steps: WorkflowStep[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}
const parseWorkflow = (path: string) => parse(read(path)) as Workflow;

const workflow = parseWorkflow(".github/workflows/restore-rehearsal.yml");
const script = read("scripts/ci/restore-rehearsal.sh");

describe("restore rehearsal", () => {
  it("blocks untrusted acceptance settings before running the restore program", () => {
    const { manifest, manifestSha256 } = JSON.parse(read("scripts/ci/extension-acceptance.json"))
      .extensions.openconditions;
    const dir = mkdtempSync(resolve(tmpdir(), "restore-acceptance-"));
    try {
      const result = spawnSync(
        "bash",
        [
          "-c",
          `
        source scripts/ci/restore-rehearsal.sh
        work="$1"
        rehearsal_extension=openconditions
        catalog_entry="$2"
        admin_api() { echo "$catalog_entry"; }
        curl() { echo 'console.error("UNVERIFIED"); process.exit(1)' > "$work/acceptance/openmapx-acceptance.mjs"; }
        rehearsal_install_extension
      `,
          "bash",
          dir,
          JSON.stringify({ id: "openconditions", manifest, manifestSha256 }),
        ],
        { cwd: root, encoding: "utf8" },
      );
      expect(result.stderr).not.toContain("UNVERIFIED");
      expect(result.stderr).toContain("acceptance program SHA-256 mismatch");
      expect(result.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs only on the nightly schedule and on manual dispatch", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(workflow.on.schedule).toEqual([{ cron: "47 2 * * *" }]);
  });

  it("is not needed by any job of the pull-request workflow", () => {
    const ci = parseWorkflow(".github/workflows/ci.yml");
    for (const job of Object.values(ci.jobs)) {
      expect([job.needs ?? []].flat()).not.toContain("restore-rehearsal");
    }
    expect(JSON.stringify(ci)).not.toContain("restore-rehearsal.yml");
    // No other workflow calls or waits for it either.
    for (const name of readdirSync(resolve(root, ".github/workflows"))) {
      if (name === "restore-rehearsal.yml") continue;
      expect(read(`.github/workflows/${name}`), name).not.toContain("restore-rehearsal");
    }
  });

  it("is one read-only job within 100 minutes, with every action pinned by commit", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    const jobs = Object.values(workflow.jobs);
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job?.["timeout-minutes"]).toBe(100);
    expect(job?.permissions).toEqual({ contents: "read" });
    for (const step of job?.steps ?? []) {
      if (!step.uses || step.uses.startsWith("./")) continue;
      expect(step.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
    expect(job?.steps.some((step) => step.run === "bash scripts/ci/restore-rehearsal.sh")).toBe(
      true,
    );
  });

  it("covers the steps the spec requires", () => {
    for (const fragment of [
      "--no-env",
      "backup import",
      "--identity",
      "restore-instance",
      "--stop-after-swap",
      "--resume",
      "restore_replay_pending",
      "Took over the lease",
      "age --decrypt",
      "backup-restored",
      "RESTORE_REHEARSAL_EXTENSION",
      "useradd -u 2001",
      "docker image rm",
      "event=pull",
      "restore-rehearsal-s3.ts",
      "verify",
    ]) {
      expect(script, fragment).toContain(fragment);
    }
  });

  it("sets the hybrid recipient on the host and checks export readiness before and after the restore", () => {
    expect(script).toContain('set_env BACKUP_RECIPIENTS "$age_recipient"');
    expect(script).toContain("edit_old_env set_backup_recipient");
    expect(script).not.toContain("backupRecipients");
    expect(script).toContain("json_get 'j.encryption'");
    expect(script.match(/^ {2}assert_adopted_configuration$/gm)).toHaveLength(2);
    expect(script).toContain('grep -Fxq "BACKUP_RECIPIENTS=$age_recipient"');
  });

  it("restores the scheduled backup of the slot it set after the seeding", () => {
    expect(script).toContain("date -u -d '-1 hour' +%H:%M");
    expect(script).toContain("job.payload?.slot === process.env.SLOT");
    expect(script).toContain('wait_for_new_job backup.schedule.run "" 900 "$slot"');
    expect(script).toContain('".$scheduled_backup.omxbackup.age"');
  });

  it("checks a backed-up tar volume after the restore", () => {
    expect(script).toContain("service_volume traefik /etc/traefik");
    expect(script).toContain(">/v/rehearsal-marker");
    expect(script).toContain("cat /v/rehearsal-marker");
  });

  it("bounds the launcher, MinIO client and tsx calls so its trap still runs", () => {
    expect(script).toMatch(
      /timeout --kill-after=\d+ "\$command_timeout" \\\n\s+\$\{instance_runner/,
    );
    expect(script).toMatch(/timeout --kill-after=\d+ \d+ docker run --rm -i/);
    expect(script).toMatch(/timeout --kill-after=\d+ \d+ pnpm -C scripts exec tsx/);
    // Every timeout also kills a command that ignores its signal.
    const timeouts = script
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#") && /(^|[\s(])timeout\s/.test(line));
    expect(timeouts.length).toBeGreaterThan(0);
    for (const line of timeouts) expect(line).toMatch(/timeout --kill-after=\d+ /);
  });

  it("removes the event log's process id file when it stops the log", () => {
    expect(script).toContain(`rm -f "\${RESTORE_REHEARSAL_EVENTS_PID_FILE:-/nonexistent}"`);
  });

  it("expects the API and data-manager to refuse with the replay message", () => {
    expect(script).toContain(RESTORE_REPLAY_PENDING_MESSAGE.replaceAll("`", "\\`"));
  });

  it("installs openconditions from the catalogue as the extension with a database role", () => {
    // The workflow names the extension, as the install smoke's does; the
    // extension-coupling policy keeps its identifiers out of scripts.
    const run = Object.values(workflow.jobs)[0]?.steps.find(
      (step) => step.run === "bash scripts/ci/restore-rehearsal.sh",
    );
    expect(run?.env).toMatchObject({
      RESTORE_REHEARSAL_EXTENSION: "openconditions",
      RESTORE_REHEARSAL_EXTENSION_ROLE: "openconditions_ingest",
      RESTORE_REHEARSAL_EXTENSION_SCHEMA: "conditions",
    });
    expect(script).toContain('install_case_extension "$rehearsal_extension"');
    expect(script).toContain("SET ROLE $extension_role;");
  });

  it("sources the smoke scripts without running them", () => {
    expect(script).toMatch(/source "\$root\/scripts\/ci\/update-smoke\.sh"/);
    expect(script).toMatch(/if \[\[ "\$\{BASH_SOURCE\[0\]\}" == "\$0" \]\]; then\s+rehearsal_main/);
    const sourced = spawnSync(
      "bash",
      [
        "-c",
        'source "$1" >/dev/null && declare -F rehearsal_main',
        "rehearsal",
        "scripts/ci/restore-rehearsal.sh",
      ],
      { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
    );
    expect(sourced.status, sourced.stderr).toBe(0);
    expect(sourced.stdout.trim()).toBe("rehearsal_main");
  });

  it("fails when restore-instance's step 9 recorded a failing health or probe check, or no checks", () => {
    const snippet =
      /cat "\$new_dir\/infra\/docker\/state\/restore-instance\.json" \| node -e '([^']+)' \|\| fail "restore-instance's step 9/.exec(
        script,
      )?.[1];
    expect(snippet).toContain("failedChecks");
    expect(snippet).toContain('id.startsWith("service.health:")');
    const verdict = (step: unknown) =>
      spawnSync(process.execPath, ["-e", snippet ?? "process.exit(9)"], {
        input: JSON.stringify({ steps: { "9": step } }),
        encoding: "utf8",
      }).status;
    const at = "2026-12-10T10:00:00.000Z";
    expect(verdict({ at, failedChecks: [] })).toBe(0);
    expect(verdict({ at, failedChecks: ["storage:data", "deployment.user"] })).toBe(0);
    expect(verdict({ at, failedChecks: ["service.health:valhalla"] })).toBe(1);
    expect(verdict({ at, failedChecks: ["service.probe:api"] })).toBe(1);
    // A container still restarting right after the start settles before the stack check.
    expect(verdict({ at, failedChecks: ["service.state:valhalla"] })).toBe(0);
    expect(verdict({ at, failedChecks: [], problem: "docker compose ps failed" })).toBe(1);
    expect(verdict({ at })).toBe(1);
  });

  it("parses as bash", () => {
    const checked = spawnSync("bash", ["-n", "scripts/ci/restore-rehearsal.sh"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(checked.status, checked.stderr).toBe(0);
  });
});

describe("restore rehearsal image recording", () => {
  function recordImages(mode = "running") {
    const work = mkdtempSync(resolve(tmpdir(), "restore-rehearsal-images-"));
    try {
      return spawnSync(
        "bash",
        [
          "-c",
          `source "$1"
work="$2"
mode="$3"
publish_release() { :; }
release_image() { echo 'registry/ops-agent@sha256:r2'; }
install_launcher() { :; }
step() {
  if [[ "$1" == 'Destroy the old instance' ]]; then
    cat "$removed_images"
    exit 0
  fi
}
sudo() {
  echo '{"images":{"api":"registry/api@sha256:api","optional":"registry/optional@sha256:optional"}}'
}
docker() {
  case "$*" in
    "image inspect --format {{.Id}} registry/ops-agent@sha256:r2") echo sha256:r2 ;;
    ps*)
      [[ "$mode" != list-failure ]] || return 1
      [[ "$*" == 'ps --quiet --filter label=com.docker.compose.project=openmapx --filter status=running' ]] || {
        echo 'unexpected container listing' >&2
        return 1
      }
      [[ "$mode" != empty ]] || return 0
      printf '%s\\n' api-container data-container extension-container duplicate-container r2-container
      ;;
    "inspect --format {{.Image}} api-container") echo sha256:api ;;
    "inspect --format {{.Image}} data-container")
      [[ "$mode" != inspect-failure ]] || return 1
      echo sha256:data
      ;;
    "inspect --format {{.Image}} extension-container") echo sha256:extension ;;
    "inspect --format {{.Image}} duplicate-container") echo sha256:api ;;
    "inspect --format {{.Image}} r2-container") echo sha256:r2 ;;
    "image inspect --format {{.Id}} {{range .RepoDigests}}{{.}} {{end}}{{range .RepoTags}}{{.}} {{end}} sha256:api")
      echo 'sha256:api registry/api@sha256:api registry/api:r1'
      ;;
    "image inspect --format {{.Id}} {{range .RepoDigests}}{{.}} {{end}}{{range .RepoTags}}{{.}} {{end}} sha256:data")
      [[ "$mode" != metadata-failure ]] || return 1
      echo 'sha256:data registry/data-manager@sha256:data'
      ;;
    "image inspect --format {{.Id}} {{range .RepoDigests}}{{.}} {{end}}{{range .RepoTags}}{{.}} {{end}} sha256:extension")
      echo 'sha256:extension registry/extension@sha256:extension registry/extension:v1'
      ;;
    *) echo "unexpected docker call: $*" >&2; return 1 ;;
  esac
}
rehearsal_destroy_old_instance`,
          "rehearsal",
          resolve(root, "scripts/ci/restore-rehearsal.sh"),
          work,
          mode,
        ],
        { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  it("records running container image IDs and pull names without requiring tags or stopped services", () => {
    const result = recordImages();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "sha256:api registry/api@sha256:api registry/api:r1",
      "sha256:data registry/data-manager@sha256:data",
      "sha256:extension registry/extension@sha256:extension registry/extension:v1",
    ]);
  });

  it.each(["empty", "list-failure", "inspect-failure", "metadata-failure"])(
    "refuses to destroy the instance when image recording fails (%s)",
    (mode) => {
      const result = recordImages(mode);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Install smoke check failed:");
    },
  );
});
