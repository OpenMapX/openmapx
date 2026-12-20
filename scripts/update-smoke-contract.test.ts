import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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
    expect(body).toContain("launcher_cli control status");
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
    expect(functionBody(script, "revert_after_migration")).toContain("update revert --yes");
    expect(caseBody(script, "unhealthy_after_migration")).toContain("/update-status");
    for (const name of ["happy", "unhealthy", "migration", "failing_migration", "slow_migration"])
      expect(caseBody(script, name)).not.toMatch(/update_apply [^\n]* backup\b/);
  });

  it("raises the PostgreSQL guard with a derived image that never runs as the service", () => {
    const body = caseBody(script, "postgres_major");
    expect(body).toContain("ENV PG_MAJOR=19");
    const wait = body.slice(body.indexOf('until attention_has "engine-data-format:postgis"'));
    expect(wait).toContain("publish_at=$((SECONDS + 60))");
    expect(wait).toContain("launcher_cli services recover-due");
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
    expect(body).toContain('"$work"/launcher-failing-migration-*.log');
    expect(body).toContain('grep -qsF "9000_update_smoke_failing_migration"');
    expect(body).toContain('grep -qsF "Database migration failed"');
    expect(body.indexOf("launcher-failing-migration-")).toBeLessThan(
      body.indexOf("assert_last_update_outcome contained"),
    );
  });

  it("lets the apply end the partial update by itself and reverts it through the launcher", () => {
    const body = caseBody(script, "unhealthy_after_migration");
    expect(body).not.toContain("pkill");
    expect(body).not.toMatch(/update_apply [^\n]*&\s*$/m);
    // update_apply requires the exit status, the end, the terminal message and
    // the audited end of a partial update.
    expect(body).toContain(
      'update_timeout_seconds=1500 update_apply after-migration "$release" "$digest" partial backup\n',
    );
    expect(body.indexOf("assert_open_update_outcome partial")).toBeLessThan(
      body.indexOf('revert_after_migration "$release"'),
    );
    expect(script).not.toContain("await_open_update_outcome");
    const open = functionBody(script, "assert_open_update_outcome");
    expect(open).toContain("launcher_cli update status");
    expect(open).toContain('"A release helper of this update runs."');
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

  it("publishes the new generation's service status before checking drift", () => {
    expect(caseBody(script, "definition_change")).toMatch(
      /update_apply definition-change[\s\S]*launcher_cli services recover-due[\s\S]*admin_api GET \/api\/admin\/system/,
    );
  });

  it("reads the update status through a launcher the updated cli image prints", () => {
    expect(caseBody(script, "definition_change")).toContain(
      "assert_launcher_update_status committed",
    );
    expect(functionBody(script, "current_cli_image")).toContain(
      "ops-agent/configuration/current/cli-image",
    );
    const print = functionBody(script, "print_launcher");
    expect(print).toContain("entry=/app/packages/cli/dist/cli.mjs");
    expect(print).toContain("entry=/app/apps/ops-agent/dist/cli.mjs");
    expect(print).toContain('docker run --rm --entrypoint /sbin/tini "$image" -- node "$entry"');
    expect(print).toContain('launcher print --image "$image"');
    expect(print).toContain(`grep -qxF "BOOTSTRAP_IMAGE='$image'"`);
    const check = functionBody(script, "assert_launcher_update_status");
    expect(check).toContain('image="$(current_cli_image)"');
    expect(check).toContain('print_launcher "$image" "$launcher"');
    expect(check).toContain('"$launcher" update status');
  });

  it.each(["install_release_one", "case_real_previous_release"])(
    "creates the initial containers with the pinned launcher in %s",
    (command) => {
      const { status, read } = runInScript({
        command,
        prelude: `
          docker() {
            if [[ "$1" == cp ]]; then echo '{"sourceSequence":1,"images":{"ops-agent":"ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}"}}' >"$3"; fi
          }
          stat() { echo 999; }
          service_containers() { echo old; }
          reset_project() { :; }
          configure_environment() { :; }
          set_env() { :; }
          publish_release() { :; }
          openmapx() { echo "checkout $*" >>"$work/calls"; }
          install_operator_launcher() { echo "install launcher" >>"$work/calls"; }
          launcher_cli() { echo "launcher $*" >>"$work/calls"; }
          assert_stack_healthy() { echo healthy >>"$work/calls"; }
          image_id_of() { echo api; }
          expected_image_id() { echo api; }
          create_admin_session() { echo session >>"$work/calls"; exit 0; }
        `,
      });
      expect(status).toBe(0);
      expect(read("calls").trim().split("\n")).toEqual([
        ...(command === "case_real_previous_release"
          ? ["install launcher", "launcher compose release"]
          : ["checkout compose release"]),
        "install launcher",
        "launcher compose render",
        "launcher services start postgis redis traefik api data-manager",
        "launcher compose up",
        "healthy",
        "session",
      ]);
    },
  );

  it("runs the installed release's launcher as the state's owner", () => {
    const install = functionBody(script, "install_operator_launcher");
    expect(install).toContain("set_state_runner");
    expect(install).toContain('print_launcher "${1:-$(current_cli_image)}" "$operator_launcher"');
    expect(install).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal shell variables.
      'launcher_argv=(${state_runner[@]+"${state_runner[@]}"} env OPENMAPX_ROOT_DIR="$root" "$operator_launcher")',
    );
    expect(functionBody(script, "set_state_runner")).toContain("state_runner=(sudo -n)");
  });

  it("checks and applies every update from the host, without a session, a receipt or the API", () => {
    for (const option of [
      "--session-file",
      "--receipt",
      "--resume",
      "--api-origin",
      "--allow-loopback-http",
    ])
      expect(script).not.toContain(option);
    expect(script).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(script).not.toContain("cookie_file");
    const apply = functionBody(script, "update_apply");
    expect(apply).toContain('update apply --release-id "$release" --digest "$digest"');
    expect(functionBody(script, "launcher_attempt")).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal shell variables.
      '"${launcher_argv[@]}" "$@"',
    );
    expect(apply).not.toContain("admin_api");
    expect(apply).not.toContain("prepare_agent_registry_access");
    for (const name of [
      "happy",
      "unhealthy",
      ...lifecycleCases,
      "upgrade_with_incompatible_extension",
    ]) {
      const body = caseBody(script, name);
      expect(body, name).toContain("< <(check_update)");
      expect(body, name).not.toContain("check_release");
      // No update or control command runs from the checkout's CLI.
      expect(body, name).not.toMatch(/(\$\(|^\s*|logged \S+ )openmapx (update|control) /m);
    }
    expect(functionBody(script, "check_update")).toContain("launcher_cli update check");
    // The rehearsal checks the installed release through the host CLI.
    expect(script).toContain("check_release() {");
    expect(script).not.toContain("prepare_agent_registry_access");
  });

  it("stops the API before the check and the apply where the case does not need it", () => {
    for (const name of [
      "happy",
      "unhealthy",
      "migration",
      "slow_migration",
      "definition_change",
      "postgres_major",
    ]) {
      const body = caseBody(script, name);
      expect(body, name).toContain("\n  stop_api\n");
      expect(body.indexOf("stop_api"), name).toBeLessThan(body.indexOf("check_update"));
    }
    for (const name of [
      "failing_migration",
      "unhealthy_after_migration",
      "real_previous_release",
      "upgrade_with_incompatible_extension",
    ])
      expect(caseBody(script, name), name).not.toContain("stop_api");
    const stop = functionBody(script, "stop_api");
    expect(stop).toContain('docker stop --time 30 "$container"');
    expect(stop).toContain("! api_answers ||");
  });

  it("turns scheduled backups off instead of waiting for them through the API", () => {
    const off = functionBody(script, "disable_background_maintenance");
    expect(off).toContain("set_env NOTABLE_PLACES_REFRESH_CRON off");
    expect(off).toContain("set_env BACKUPS_SCHEDULE_ENABLED false");
    expect(functionBody(script, "install_release_one")).toContain("disable_background_maintenance");
    expect(caseBody(script, "real_previous_release")).toContain("disable_background_maintenance");
    expect(script).not.toContain("update_refused_by_backup_job");
    expect(script).not.toContain("wait_for_backup_job");
    expect(script).not.toContain("/api/admin/jobs?status=active");
  });

  it("requires the apply to say it could not check a channel build's extensions", () => {
    const body = caseBody(script, "upgrade_with_incompatible_extension");
    expect(body).toContain(
      'grep -qF "cannot check your installed extensions in advance" "$work/update-incompatible.log"',
    );
    expect(body.indexOf("cannot check your installed extensions")).toBeGreaterThan(
      body.indexOf("update_apply incompatible"),
    );
  });

  /**
   * Sources the script into a fresh bash with `work` set to a temporary
   * directory, defines `fail` to print and exit, runs `prelude` (fakes) and
   * then `command`, and prints the command's status. Returns its stdout,
   * stderr, exit status and the files the command left in `work`.
   */
  function runInScript(input: {
    prelude: string;
    command: string;
    env?: Record<string, string>;
    files?: Record<string, string>;
  }) {
    const work = mkdtempSync(join(tmpdir(), "update-smoke-"));
    try {
      for (const [name, content] of Object.entries(input.files ?? {})) {
        mkdirSync(dirname(join(work, name)), { recursive: true });
        writeFileSync(join(work, name), content, { mode: 0o755 });
      }
      const result = spawnSync(
        "bash",
        [
          "-c",
          `source "$1" >/dev/null
           set +e
           work="$2"
           fail() { echo "fail: $*"; exit 1; }
           ${input.prelude}
           ${input.command}
           echo "status $?"`,
          "update-smoke",
          "scripts/ci/update-smoke.sh",
          work,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "", WORK: work, ...input.env },
          timeout: 60_000,
        },
      );
      // The files are read before the directory is removed.
      const left = new Map<string, string>();
      for (const entry of readdirSync(work, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          left.set(relative(work, path), readFileSync(fd, "utf8"));
        } finally {
          closeSync(fd);
        }
      }
      const read = (name: string) => left.get(name) ?? "";
      const has = (name: string) => left.has(name);
      return { stdout: result.stdout, stderr: result.stderr, status: result.status, read, has };
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  it.each(["install", "update"])(
    "waits for the API's five-minute compatibility retry after a reviewed %s",
    (operation) => {
      const run = runInScript({
        command: "case_upgrade_with_incompatible_extension",
        env: {
          UPDATE_SMOKE_INCOMPATIBLE_EXTENSION: "openconditions",
          UPDATE_SMOKE_REVIEWED_EXTENSION: operation === "update" ? "1" : "",
        },
        files: {
          "state/ops-agent/extensions/openconditions.json": JSON.stringify({
            id: "openconditions",
            next: { integrations: { overlay: {} } },
          }),
        },
        prelude: `
          infra="$work"
          extension_services=(tiles)
          install_release_one() { :; }
          install_case_extension() { extension_id="$1"; echo install; }
          reviewed_extension_update() { extension_id="$1"; echo update; }
          retire_extension_services() { :; }
          publish_release() { :; }
          check_update() { echo "r2 digest"; }
          update_apply() { echo "cannot check your installed extensions in advance" >"$work/update-incompatible.log"; }
          assert_stack_healthy() { :; }
          image_id_of() { echo r2; }
          expected_image_id() { echo r2; }
          sleep() { SECONDS=$((SECONDS + $1)); }
          attention_has() {
            [[ "$1" == extension-incompatible:openconditions && $SECONDS -ge 300 ]] || return 1
            echo warning
          }
          installed_extension_field() { echo true; }
          assert_services_healthy() { echo "healthy $*"; }
          admin_api() { echo '[{"id":"overlay","enabled":false,"loadState":"failed","loadErrorPhase":"platform"}]'; }
          openmapx() { echo "$*"; exit 0; }
        `,
      });
      expect(run.status, run.stderr || run.stdout).toBe(0);
      expect(run.stdout).toContain(`\n${operation}\n`);
      expect(run.stdout).toContain("warning\nhealthy tiles\next disable openconditions");
    },
  );

  it("pins the reviewed store releases without replacing the advisory snapshot or trust", () => {
    const catalog = {
      sourcesKey: "sources",
      killSwitch: { critical: [["other", "1.0.0"]] },
      entries: [{ id: "openconditions", trust: "verified" }, { id: "other" }],
    };
    const run = runInScript({
      files: { before: JSON.stringify(catalog) },
      prelude: `catalog_redis() {
        case "$*" in
          'GET extstore:catalog') cat "$work/before" ;;
          '-x SET extstore:catalog') cat >"$work/after"; echo OK ;;
          *) return 1 ;;
        esac
      }`,
      command: "pin_extension_release openconditions previous",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.read("after"))).toEqual({
      ...catalog,
      entries: [
        {
          ...catalog.entries[0],
          version: "0.10.0",
          manifest:
            "https://github.com/OpenConditions/openconditions/releases/download/v0.10.0/extension.json",
          manifestSha256: "7ada0d672b80727aa0d066f730cf12e67a80a19f40d13804f3917ee9be591d45",
        },
        catalog.entries[1],
      ],
    });
  });

  it("reads regular output files without following a link in the smoke fixture", () => {
    const run = runInScript({
      files: { "nested/result": "done" },
      prelude: "",
      command: 'ln -s nested/result "$work/link"',
    });
    expect(run.status).toBe(0);
    expect(run.read("nested/result")).toBe("done");
    expect(run.has("link")).toBe(false);
  });

  /** The launcher's instance directory: this checkout, as the launcher resolves it. */
  const instance = realpathSync(root);
  /** Another instance on the same Docker daemon. */
  const otherInstance = "/srv/other-openmapx";
  const release = "update-smoke-r2";
  const digest = "a".repeat(64);
  const updateId = "0d3c2b1a-4f5e-4a6b-8c7d-9e0f1a2b3c4d";
  /** The installed release's cli image, which its launcher runs, and the candidate's. */
  const cliImage = `localhost:5000/openmapx/cli@sha256:${"9".repeat(64)}`;
  const candidateImage = `localhost:5000/openmapx/cli@sha256:${"8".repeat(64)}`;
  const runningImageId = `sha256:${"1".repeat(64)}`;
  const helperImageId = `sha256:${"f".repeat(64)}`;
  /** The fake clock's start, 2026-12-13T12:00:00Z, in seconds since the epoch. */
  const now = 1797163200;
  const ids = {
    outer: "a1".repeat(32),
    candidate: "c2".repeat(32),
    other: "e3".repeat(32),
    service: "d4".repeat(32),
    finish: "b5".repeat(32),
    status: "f6".repeat(32),
  };
  const applyArgs = ["update", "apply", "--release-id", release, "--digest", digest, "--no-backup"];

  interface ContainerSpec {
    id: string;
    image: string;
    argv: string[];
    launcherImage?: string;
    release?: string;
    instance?: string;
    workdir?: string;
    startedAt?: string;
    compose?: string;
    entrypoint?: string[];
    launcher?: boolean;
  }

  /** A running container as `docker inspect` describes it; by default a launcher container of this instance. */
  function container(spec: ContainerSpec) {
    const dir = spec.instance ?? instance;
    return {
      Id: spec.id,
      Image: spec.image,
      State: {
        Status: "running",
        Running: true,
        StartedAt: spec.startedAt ?? "2026-12-13T12:00:05.123456789Z",
      },
      Config: {
        Entrypoint: spec.entrypoint ?? ["/sbin/tini"],
        Cmd: ["--", "node", "/app/packages/cli/dist/cli.mjs", ...spec.argv],
        WorkingDir: spec.workdir ?? dir,
        Env: [
          "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          `OPENMAPX_ROOT_DIR=${dir}`,
          ...(spec.launcher === false ? [] : ["OPENMAPX_LAUNCHER_VERSION=1"]),
          `OPENMAPX_LAUNCHER_IMAGE=${spec.launcherImage ?? cliImage}`,
          ...(spec.release ? [`OPENMAPX_LAUNCHER_RELEASE=${spec.release}`] : []),
        ],
        Labels: spec.compose
          ? { "com.docker.compose.project": spec.compose, "com.docker.compose.service": "api" }
          : {},
      },
    };
  }
  type Container = ReturnType<typeof container>;

  /** The installed release's launcher container of the apply, and the candidate's it runs the apply again in. */
  const outerSpec: ContainerSpec = { id: ids.outer, image: runningImageId, argv: applyArgs };
  const candidateSpec: ContainerSpec = {
    id: ids.candidate,
    image: helperImageId,
    argv: applyArgs,
    launcherImage: candidateImage,
    release: `sha256:${digest}`,
    startedAt: "2026-12-13T12:00:09.5Z",
  };
  const outer = container(outerSpec);
  const candidate = container(candidateSpec);
  /** The same apply, run by another instance on the same daemon. */
  const otherApply = container({ ...candidateSpec, id: ids.other, instance: otherInstance });
  /** A Compose service of the project. */
  const service = container({
    id: ids.service,
    image: runningImageId,
    argv: ["serve"],
    compose: "openmapx",
  });

  /** A line of the follower's record: "<id> <image id> <release|-> <started>". */
  const observedLine = (entry: Container) =>
    [
      entry.Id,
      entry.Image,
      entry.Config.Env.find((item) => item.startsWith("OPENMAPX_LAUNCHER_RELEASE="))?.slice(26) ??
        "-",
      Math.floor(Date.parse(entry.State.StartedAt) / 1000),
    ].join(" ");

  /**
   * A fake `docker` over $WORK/containers.json (what `docker inspect` returns
   * for each running container) and $WORK/images.json (image references to
   * IDs). Each call is recorded in $WORK/docker-calls; `kill` and `stop`
   * remove the container, as a launcher container's --rm does. Unrecorded:
   * `fake-start` adds $WORK/started.json, the containers a launch starts, and
   * `fake-exit` removes containers whose CLI ended.
   */
  const fakeDocker = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const file = (name) => path.join(process.env.WORK, name);
const read = (name, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file(name), "utf8"));
  } catch {
    return fallback;
  }
};
const save = (list) => {
  fs.writeFileSync(file("containers.json.tmp"), JSON.stringify(list));
  fs.renameSync(file("containers.json.tmp"), file("containers.json"));
};
const args = process.argv.slice(2);
const [command, ...rest] = args;
if (!command.startsWith("fake-")) fs.appendFileSync(file("docker-calls"), args.join(" ") + "\n");
const containers = read("containers.json", []);
const valued = new Set(["--format", "--time", "--signal", "--filter", "--since", "--until"]);
const operands = rest.filter((arg, index) => !arg.startsWith("-") && !valued.has(rest[index - 1]));
const find = (id) => containers.find((entry) => entry.Id === id);
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(1);
};
switch (command) {
  case "ps":
    for (const entry of containers) if (entry.State.Running) process.stdout.write(entry.Id + "\n");
    break;
  case "inspect": {
    const found = operands.map(find).filter(Boolean);
    process.stdout.write(JSON.stringify(found, null, 2) + "\n");
    if (found.length !== operands.length) fail("Error: No such object");
    break;
  }
  case "container":
    if (operands[0] !== "inspect" || !find(operands[1])) fail("Error: No such container: " + operands[1]);
    process.stdout.write(operands[1] + "\n");
    break;
  case "image": {
    const images = read("images.json", {});
    if (operands[0] !== "inspect" || !(operands[1] in images)) fail("Error: No such image: " + operands[1]);
    process.stdout.write(images[operands[1]] + "\n");
    break;
  }
  case "fake-start":
    save([...containers, ...read("started.json", [])]);
    break;
  case "kill":
  case "stop":
  case "fake-exit":
    save(containers.filter((entry) => !operands.includes(entry.Id)));
    break;
  case "logs":
  case "rm":
    break;
  case "events":
    if (fs.existsSync(file("events"))) process.stdout.write(fs.readFileSync(file("events"), "utf8"));
    break;
  default:
    fail("fake docker: unexpected docker " + args.join(" "));
}
`;

  /** Waits until the follower of $NAME recorded every container in $SEEN. */
  const awaitSeen = `#!/usr/bin/env bash
for _ in $(seq 1 250); do
  missing=0
  for id in $SEEN; do
    grep -q "^$id " "$WORK/launchers-$NAME" 2>/dev/null || missing=1
  done
  [ "$missing" = 0 ] && exit 0
  sleep 0.02
done
echo "await-seen: the follower of $NAME did not record $SEEN" >&2
exit 1
`;

  /**
   * The installed launcher: records its arguments, starts the containers of
   * $WORK/started.json, waits until the follower recorded them, prints
   * $OUTPUT, ends the containers in $EXIT_IDS and exits with $CODE.
   */
  const fakeLauncher = String.raw`#!/usr/bin/env bash
printf '%s\n' "$*" >>"$WORK/launcher-args"
"$WORK/fake-docker" fake-start
"$WORK/await-seen" || exit 99
printf '%s\n' "$OUTPUT"
# shellcheck disable=SC2086
"$WORK/fake-docker" fake-exit $EXIT_IDS
exit "$CODE"
`;

  /**
   * Runs `command` against the fake Docker daemon, launcher and clock, with
   * the containers `before` running and the containers `started` started by
   * the launch. `timeout` drops its two options, or, with $TIMEOUT_CODE, starts
   * the containers, waits until they are followed, advances the clock past the
   * deadline and returns that status instead of running the launcher. The
   * fakes call /bin/sleep and /bin/date by path: bash 3.2 replaces a background
   * function's subshell with the program `command` names.
   */
  function withFakes(fixture: {
    before?: Container[];
    started?: Container[];
    files?: Record<string, string>;
    env?: Record<string, string>;
    prelude?: string;
    command: string;
  }) {
    return runInScript({
      files: {
        "fake-docker": fakeDocker,
        "fake-launcher": fakeLauncher,
        "await-seen": awaitSeen,
        clock: `${now}\n`,
        "containers.json": JSON.stringify(fixture.before ?? []),
        "started.json": JSON.stringify(fixture.started ?? []),
        "images.json": JSON.stringify({
          [cliImage]: runningImageId,
          [candidateImage]: helperImageId,
          [`localhost:5000/openmapx/cli:${release}`]: helperImageId,
        }),
        "state/ops-agent/configuration/current/cli-image": `${cliImage}\n`,
        ...fixture.files,
      },
      env: {
        TIMEOUT_CODE: "",
        SEEN: "",
        EXIT_IDS: "",
        NAME: "",
        OUTPUT: "",
        CODE: "0",
        ...fixture.env,
      },
      prelude: `
        docker() { "$work/fake-docker" "$@"; }
        state_cat() { cat "$work/state/$1"; }
        date() { if [[ "\${1:-}" == +%s ]]; then cat "$work/clock"; else /bin/date "$@"; fi; }
        sleep() { SECONDS=$((SECONDS + 30)); /bin/sleep 0.02; }
        launcher_argv=("$work/fake-launcher")
        timeout() {
          echo "timeout $1 $2" >>"$work/calls"
          if [[ -n "$TIMEOUT_CODE" ]]; then
            "$work/fake-docker" fake-start
            "$work/await-seen" || return 99
            echo "$(($(cat "$work/clock") + $2))" >"$work/clock"
            return "$TIMEOUT_CODE"
          fi
          shift 2
          "$@"
        }
        ${fixture.prelude ?? ""}`,
      command: fixture.command,
    });
  }

  /** The `docker kill` and `docker stop` calls the fake daemon recorded. */
  const stopped = (calls: string) => calls.split("\n").filter((line) => /^(kill|stop) /.test(line));

  it("lists only this instance's launcher containers running the command on the images", () => {
    const before = [
      service,
      outer,
      candidate,
      otherApply,
      // This instance's CLI, running another command.
      container({ id: ids.status, image: runningImageId, argv: ["update", "status"] }),
      // OPENMAPX_ROOT_DIR names this instance, the working directory another.
      container({ ...outerSpec, id: "a7".repeat(32), workdir: "/srv" }),
      // The command's words, but not as its arguments.
      container({ ...outerSpec, id: "c9".repeat(32), argv: ["--release-id", "update", "apply"] }),
      // Not started by a launcher.
      container({ ...outerSpec, id: "b8".repeat(32), launcher: false }),
      container({ ...outerSpec, id: "da".repeat(32), entrypoint: ["/bin/sh"] }),
    ];
    const { stdout } = withFakes({
      before,
      command: `
        echo "candidate: $(launcher_containers "${helperImageId}" update apply --release-id ${release} | tr '\\n' ',')"
        echo "apply: $(launcher_containers any update apply | cut -d' ' -f1 | tr '\\n' ',')"
        echo "all: $(launcher_containers any | cut -d' ' -f1 | tr '\\n' ',')"`,
    });
    expect(stdout).toContain(`candidate: ${observedLine(candidate)},\n`);
    expect(stdout).toContain(`apply: ${ids.outer},${ids.candidate},\n`);
    expect(stdout).toContain(
      `all: ${ids.outer},${ids.candidate},${ids.status},${"c9".repeat(32)},\n`,
    );
  });

  it.each(["ps", "inspect", "malformed"] as const)(
    "refuses to start or adopt any launcher when the first %s inventory fails",
    (failure) => {
      const { stdout, read } = withFakes({
        before: [outer],
        prelude: `docker() {
           if [[ "$1" == "${failure}" ]]; then return 1; fi
           if [[ "$1" == inspect && "${failure}" == malformed ]]; then echo not-json; return 0; fi
           "$work/fake-docker" "$@"
        }`,
        command: `launcher_attempt check check "${runningImageId}" update status`,
      });
      expect(stdout).toContain("fail: could not list this instance's launcher containers");
      expect(read("launcher-args")).toBe("");
      expect(read("launcher-ledger")).toBe("");
      expect(stopped(read("docker-calls"))).toEqual([]);
    },
  );

  it("does not mistake an unavailable inventory for the last launcher exiting", () => {
    const { stdout } = withFakes({
      prelude: "docker() { return 1; }",
      command: "await_launchers_gone any || echo unverified",
    });
    expect(stdout).toContain("unverified");
  });

  it("never adds an older launcher to this run's cleanup ledger", () => {
    const old = container({ ...candidateSpec, startedAt: "2026-12-13T11:00:00Z" });
    const { read } = withFakes({
      before: [old, outer],
      env: { NAME: "test", SEEN: ids.outer },
      prelude: `started=${now}`,
      command: `follow_launchers test "${runningImageId} ${helperImageId}" "$started" update apply &
        launcher_follower=$!
        "$work/await-seen"
        stop_follower`,
    });
    expect(read("launcher-ledger").trim()).toBe(ids.outer);
  });

  it("stops only the launcher containers this run followed when the smoke exits", () => {
    const status = container({ id: ids.status, image: runningImageId, argv: ["update", "status"] });
    const { status: exit, read } = withFakes({
      before: [outer, candidate, otherApply, status],
      files: {
        // The other instance's container cannot get here, nor can one gone already.
        "launcher-ledger": `${[ids.candidate, ids.other, ids.finish].join("\n")}\n`,
      },
      prelude: `
        dump_diagnostics() { :; }
        stop_loopback_registry() { :; }
        on_exit() { exit "$1"; }
        trap update_exit EXIT`,
      command: "exit 7",
    });
    expect(exit).toBe(7);
    expect(stopped(read("docker-calls"))).toEqual([`stop --time 120 ${ids.candidate}`]);
  });

  it("stops launcher containers and their follower when the smoke exits", () => {
    const exit = functionBody(script, "update_exit");
    expect(exit).toContain("stop_own_launchers");
    expect(exit).toContain("stop_follower");
    expect(exit.indexOf("stop_own_launchers")).toBeLessThan(exit.indexOf("on_exit"));
    expect(functionBody(script, "dump_diagnostics")).toContain("launcher_containers any");
    // A follower whose smoke ended stops by itself.
    expect(functionBody(script, "follow_launchers")).toContain('kill -0 "$$"');
  });

  const oci = `sha256:${"e".repeat(64)}`;
  const updateRecord = {
    version: 1,
    updateId,
    apiJobId: null,
    maintenanceId: null,
    from: { releaseId: "update-smoke-r1" },
    to: {
      releaseId: release,
      manifestDigest: `sha256:${digest}`,
      ociDigest: oci,
      helperImageId,
    },
    backupId: null,
  };
  const attemptRecord = {
    version: 1,
    updateId,
    attemptId: "6b1f2e3d-4c5b-4a69-8877-665544332211",
    mode: "apply",
    leaseId: "7c2e3f4a-5d6c-4b7a-9988-776655443322",
    leaseChild: null,
    launchedBy: "host-cli",
    launcherContainerId: ids.candidate,
  };
  const startEntry = {
    action: "update.apply",
    updateId,
    from: "update-smoke-r1",
    to: release,
    manifestDigest: `sha256:${digest}`,
    backupId: null,
  };
  const endEntry = (outcome: string) => ({ action: "update.apply.ended", updateId, outcome });
  const terminal: Record<string, string> = {
    committed:
      "Verify the running container image digests and service health before declaring the update complete.",
    rolled_back:
      "update-smoke-r1 still runs. Fix the reported cause, then run openmapx update check again.",
    contained:
      "update-smoke-r1 still runs. Fix the reported cause, then run openmapx update check again.",
    partial:
      "The update is still open: run openmapx update status, then openmapx update finish or openmapx update revert.",
  };
  /** What the apply prints when it ends with `outcome`; null: it was killed before it ended. */
  const output = (outcome: string | null) =>
    [
      `Running the update in release ${release}.`,
      `Applying ${release} as update ${updateId}`,
      ...(outcome
        ? [`The update ${updateId} to ${release} ended ${outcome}.`, terminal[outcome] ?? ""]
        : []),
    ].join("\n");
  const lines = (entries: object[]) =>
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const updateDir = `state/ops-agent/release-updates/${updateId}`;

  interface RecordChange {
    update?: object;
    attempt?: object;
    audit?: object[];
    log?: string;
    helpers?: string;
    observed?: string[];
  }

  /** The records an apply ending `expected` leaves, with `change` applied. */
  function recordFiles(change: RecordChange, expected: string, backup: boolean) {
    const backupId = backup ? `pre-update-${updateId}` : null;
    return {
      [`${updateDir}/update.json`]: JSON.stringify({ ...updateRecord, backupId, ...change.update }),
      [`${updateDir}/attempt-1.json`]: JSON.stringify({ ...attemptRecord, ...change.attempt }),
      "state/ops-agent/control-audit.jsonl": lines(
        change.audit ?? [
          { ...startEntry, backupId },
          ...(expected === "killed" ? [] : [endEntry(expected)]),
        ],
      ),
      [`manifest-oci-${release}`]: `${oci}\n`,
      events: change.helpers ?? "",
    };
  }

  describe("an update applied through the installed launcher", () => {
    /**
     * Runs update_apply against the fake launcher, which starts the outer and
     * the candidate's launcher containers, prints `output` (by default what an
     * apply ending `expected` prints) and exits with `code`.
     */
    function apply(fake: {
      expected: string;
      code: number;
      output?: string;
      backup?: boolean;
      timeoutCode?: number;
      before?: Container[];
      exitIds?: string[];
      records?: string;
    }) {
      return withFakes({
        before: fake.before ?? [otherApply, service],
        started: [outer, candidate],
        files: recordFiles({}, fake.records ?? fake.expected, fake.backup ?? false),
        env: {
          OUTPUT: fake.output ?? output(fake.expected === "killed" ? null : fake.expected),
          CODE: String(fake.code),
          TIMEOUT_CODE: fake.timeoutCode === undefined ? "" : String(fake.timeoutCode),
          NAME: "happy",
          SEEN: `${ids.outer} ${ids.candidate}`,
          EXIT_IDS: (fake.exitIds ?? [ids.outer, ids.candidate]).join(" "),
        },
        command: `update_apply happy ${release} ${digest} ${fake.expected}${fake.backup ? " backup" : ""}`,
      });
    }

    it("runs update apply through the launcher and follows only this instance's launcher containers", () => {
      const { stdout, read, has } = apply({ expected: "committed", code: 0 });
      expect(stdout).toContain("status 0");
      expect(read("launcher-args").trim()).toBe(
        `update apply --release-id ${release} --digest ${digest} --no-backup`,
      );
      expect(read("calls")).toContain("timeout --kill-after=60 1200");
      expect(read("update-happy.log")).toContain(output("committed"));
      expect(read("launchers-happy").trim().split("\n")).toEqual([
        observedLine(outer),
        observedLine(candidate),
      ]);
      expect(read("launcher-ledger").trim().split("\n")).toEqual([ids.outer, ids.candidate]);
      for (const id of [ids.outer, ids.candidate])
        expect(has(`launcher-happy-${id.slice(0, 12)}.log`)).toBe(true);
      expect(has(`launcher-happy-${ids.other.slice(0, 12)}.log`)).toBe(false);
      expect(stopped(read("docker-calls"))).toEqual([]);
    });

    it("takes the pre-update backup only when asked to", () => {
      const { stdout, read } = apply({ expected: "committed", code: 0, backup: true });
      expect(read("launcher-args").trim()).toBe(
        `update apply --release-id ${release} --digest ${digest}`,
      );
      expect(stdout).toContain("status 0");
    });

    it.each(["rolled_back", "contained", "partial"])(
      "accepts an apply that ends %s when that is expected",
      (outcome) => {
        expect(apply({ expected: outcome, code: 1 }).stdout).toContain("status 0");
      },
    );

    it("accepts a killed apply that recorded its start and nothing after it", () => {
      expect(apply({ expected: "killed", code: 137 }).stdout).toContain("status 0");
    });

    it.each<[string, Parameters<typeof apply>[0], string]>([
      [
        "a success where the update must roll back",
        { expected: "rolled_back", code: 0, output: output("committed"), records: "committed" },
        "exited 0, not 1",
      ],
      [
        "a refusal before any record",
        {
          expected: "rolled_back",
          code: 1,
          output: "The update was refused: too little free space.",
        },
        `the apply to ${release} recorded no update`,
      ],
      [
        "a success without a record",
        {
          expected: "committed",
          code: 0,
          output: `Release ${release} is already running. Nothing was changed.`,
        },
        `the apply to ${release} recorded no update`,
      ],
      [
        "another outcome than the expected one",
        { expected: "rolled_back", code: 1, output: output("contained"), records: "contained" },
        "are not those of a host apply",
      ],
      [
        "a kill where the update must commit",
        { expected: "committed", code: 137, output: output(null), records: "killed" },
        "exited 137, not 0",
      ],
      [
        "another failing status than the outcome's",
        { expected: "rolled_back", code: 2 },
        "exited 2, not 1",
      ],
      [
        "an end where the apply was to be killed",
        { expected: "killed", code: 137, output: output("committed"), records: "committed" },
        "are not those of a host apply",
      ],
    ])("fails on %s", (_, fake, message) => {
      const { stdout } = apply(fake);
      expect(stdout).toContain(`fail: `);
      expect(stdout).toContain(message);
      expect(stdout).not.toContain("status 0");
    });

    it.each([124, 137])(
      "stops this run's launcher containers of an apply that stalls (%i)",
      (code) => {
        const { stdout, read } = apply({ expected: "rolled_back", code: 1, timeoutCode: code });
        expect(stdout).toContain(
          `fail: openmapx update apply --release-id ${release} --digest ${digest} --no-backup did not finish within 1200s`,
        );
        expect(stopped(read("docker-calls"))).toEqual([
          `stop --time 120 ${ids.outer} ${ids.candidate}`,
        ]);
      },
    );

    it("refuses to apply while a launcher container of this instance runs, and leaves it running", () => {
      const status = container({
        id: ids.status,
        image: runningImageId,
        argv: ["update", "status"],
      });
      const { stdout, read } = apply({
        expected: "committed",
        code: 0,
        before: [status, otherApply],
      });
      expect(stdout).toContain("fail: launcher containers of this instance already run");
      expect(stdout).toContain(ids.status);
      expect(read("launcher-args")).toBe("");
      expect(stopped(read("docker-calls"))).toEqual([]);
    });

    it("fails when a launcher container of the apply outlives its CLI, stopping only that one", () => {
      const { stdout, read } = apply({ expected: "committed", code: 0, exitIds: [ids.outer] });
      expect(stdout).toContain(
        `fail: launcher containers of openmapx update apply --release-id ${release}`,
      );
      expect(stdout).toContain(
        `still ran a minute after it returned and were stopped: ${ids.candidate}`,
      );
      expect(stopped(read("docker-calls"))).toEqual([`stop --time 120 ${ids.candidate}`]);
    });
  });

  describe("the host's update check", () => {
    const digest = "b".repeat(64);
    const check = (output: string) =>
      runInScript({
        env: { OUTPUT: output },
        prelude: `launcher_cli() { echo "$*" >"$work/check-args"; printf '%s\\n' "$OUTPUT"; }`,
        command: "check_update",
      });
    const header = `Checked release: update-smoke-r2\nManifest digest: ${digest}\nRunning release: update-smoke-r1`;

    it("prints the release the check offers to apply", () => {
      const { stdout, read } = check(
        `${header}\nThis check found no reason to refuse it.\nApply it: openmapx update apply --release-id update-smoke-r2 --digest ${digest}`,
      );
      expect(read("check-args").trim()).toBe("update check");
      expect(stdout).toContain(`update-smoke-r2 ${digest}\nstatus 0`);
    });

    it.each([
      ["a refused release", `${header}\nThis release cannot be applied: the schema is newer`],
      ["a running release", `${header}\nThis release is already running.`],
      ["an open update", `${header}\nAn update is open: run openmapx update status`],
      [
        "another release",
        `${header}\nApply it: openmapx update apply --release-id update-smoke-r3 --digest ${digest}`,
      ],
    ])("fails on %s", (_, output) => {
      expect(check(output).stdout).toContain(
        "fail: openmapx update check did not offer to apply update-smoke-r2",
      );
    });
  });

  describe("the records of a host apply", () => {
    function records(change: RecordChange, expected = "committed", backup = false, previous = "") {
      return withFakes({
        files: {
          ...recordFiles(change, expected, backup),
          "update-happy.log": change.log ?? output(expected === "killed" ? null : expected),
          "launchers-happy": `${(change.observed ?? [observedLine(outer), observedLine(candidate)]).join("\n")}\n`,
        },
        command: `assert_host_update_records happy ${updateId} ${release} ${digest} ${now} ${expected} "${backup ? "backup" : ""}" "${previous}"`,
      }).stdout;
    }

    it("accepts the records of an apply the host ran in the candidate's launcher container", () => {
      expect(records({})).toContain("status 0");
      expect(records({}, "committed", true)).toContain("status 0");
      for (const outcome of ["rolled_back", "contained", "partial", "killed"])
        expect(records({}, outcome), outcome).toContain("status 0");
    });

    it.each<[string, RecordChange, string?]>([
      [
        "another registry digest",
        { update: { to: { ...updateRecord.to, ociDigest: `sha256:${"0".repeat(64)}` } } },
      ],
      [
        "another manifest digest",
        { update: { to: { ...updateRecord.to, manifestDigest: `sha256:${"1".repeat(64)}` } } },
      ],
      [
        "another helper image",
        { update: { to: { ...updateRecord.to, helperImageId: `sha256:${"2".repeat(64)}` } } },
      ],
      ["an API job", { update: { apiJobId: "job-1" } }],
      ["a maintenance", { update: { maintenanceId: "m-1" } }],
      ["a backup not asked for", { update: { backupId: `pre-update-${updateId}` } }],
      ["an attempt the agent launched", { attempt: { launchedBy: "cli" } }],
      ["an attempt outside a launcher container", { attempt: { launcherContainerId: null } }],
      [
        "an attempt in a container the apply did not start",
        { attempt: { launcherContainerId: "c".repeat(64) } },
      ],
      [
        "an attempt in the installed release's launcher container",
        { attempt: { launcherContainerId: ids.outer } },
      ],
      [
        "an attempt in a launcher container of another release",
        {
          observed: [
            observedLine(outer),
            observedLine(candidate).replace(`sha256:${digest}`, `sha256:${"b".repeat(64)}`),
          ],
        },
      ],
      [
        "an attempt in a launcher container that started before the apply",
        {
          observed: [
            observedLine(outer),
            observedLine(container({ ...candidateSpec, startedAt: "2026-12-13T11:59:00Z" })),
          ],
        },
      ],
      ["no audited start", { audit: [endEntry("committed")] }],
      ["two audited starts", { audit: [startEntry, startEntry, endEntry("committed")] }],
      [
        "an audited start from another release",
        { audit: [{ ...startEntry, from: "update-smoke-r0" }, endEntry("committed")] },
      ],
      ["no audited end", { audit: [startEntry] }],
      ["another audited end", { audit: [startEntry, endEntry("unknown")] }],
      ["no reported end", { log: output(null) }],
      [
        "another reported end",
        { log: output("committed").replace("ended committed.", "ended partial.") },
      ],
      ["no terminal message", { log: output("committed").replace(terminal.committed ?? "", "") }],
      [
        "the terminal message of another outcome",
        { log: output("rolled_back").replace(terminal.rolled_back ?? "", terminal.partial ?? "") },
        "rolled_back",
      ],
      ["an audited end of a killed apply", { audit: [startEntry, endEntry("unknown")] }, "killed"],
      ["a reported end of a killed apply", { log: output("committed") }, "killed"],
    ])("refuses %s", (_, change, expected) => {
      expect(records(change, expected)).toContain(
        `fail: the records of the update ${updateId} to ${release} are not those of a host apply`,
      );
    });

    it("requires the candidate bootstrap container when replacing an old launcher", () => {
      const previous = `ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}`;
      const log = output("committed").replace(`Running the update in release ${release}.\n`, "");
      const observed = [observedLine(candidate).replace(`sha256:${digest}`, "-")];
      expect(records({ log, observed }, "committed", false, previous)).toContain("status 0");
      expect(
        records({ log, observed: [observedLine(outer)] }, "committed", false, previous),
      ).toContain("fail: the records");
    });

    it("refuses an apply that did not run in the candidate's release", () => {
      expect(
        records({
          log: output("committed").replace(`Running the update in release ${release}.\n`, ""),
        }),
      ).toContain(`fail: the apply did not run itself again in the release ${release}`);
    });

    it("refuses a release helper the agent launched meanwhile", () => {
      expect(
        records({ helpers: "openmapx-api-run-1\nopenmapx-release-helper-0d3c2b1a\n" }),
      ).toContain("fail: the operations agent launched a release helper during the host apply");
    });
  });

  describe("the apply the migration case kills while it soaks", () => {
    const progressRecord = {
      version: 1,
      updateId,
      attemptId: attemptRecord.attemptId,
      phase: "soaking",
      outcome: null,
    };

    function kill(
      input: {
        before?: Container[];
        progress?: object;
        attempt?: object;
        observed?: string[];
        log?: string;
        applyEnded?: boolean;
        timeoutSeconds?: number;
        /** The progress every read after the first returns. */
        progressLater?: object;
      } = {},
    ) {
      return withFakes({
        before: input.before ?? [outer, candidate, otherApply, service],
        files: {
          [`${updateDir}/progress.json`]: JSON.stringify({ ...progressRecord, ...input.progress }),
          [`${updateDir}/attempt-1.json`]: JSON.stringify({ ...attemptRecord, ...input.attempt }),
          "update-migration.log": input.log ?? output(null),
          "launchers-migration": `${(input.observed ?? [observedLine(outer), observedLine(candidate)]).join("\n")}\n`,
          ...(input.progressLater
            ? {
                "progress-later.json": JSON.stringify({
                  ...progressRecord,
                  ...input.progressLater,
                }),
              }
            : {}),
        },
        prelude: `${
          input.applyEnded
            ? "(exit 1) & apply=$!"
            : `command sleep 10 >/dev/null 2>&1 </dev/null & apply=$!
               trap 'kill "$apply" 2>/dev/null' EXIT`
        }
          state_cat() {
            if [[ "$1" == */progress.json && -f "$work/progress-later.json" ]]; then
              if [[ -f "$work/progress-read" ]]; then cat "$work/progress-later.json"; return; fi
              : >"$work/progress-read"
            fi
            cat "$work/state/$1"
          }`,
        command: `${input.timeoutSeconds ? `update_timeout_seconds=${input.timeoutSeconds} ` : ""}kill_apply_while_soaking migration ${release} ${digest} ${now} "$apply"
          echo "killed $killed_update_id"`,
      });
    }

    it("kills only the launcher container the first attempt names, once it is proven this run's", () => {
      const { stdout, read } = kill();
      expect(stdout).toContain(`killed ${updateId}`);
      expect(stopped(read("docker-calls"))).toEqual([`kill --signal KILL ${ids.candidate}`]);
      expect(read("containers.json")).not.toContain(ids.candidate);
      expect(read("containers.json")).toContain(ids.other);
    });

    it.each<[string, Parameters<typeof kill>[0], string]>([
      [
        "the installed release's launcher container",
        { attempt: { launcherContainerId: ids.outer } },
        "is no running launcher container of this instance",
      ],
      [
        "another instance's launcher container",
        { attempt: { launcherContainerId: ids.other } },
        "is no running launcher container of this instance",
      ],
      [
        "a container that is gone",
        { attempt: { launcherContainerId: "c".repeat(64) } },
        "is no running launcher container of this instance",
      ],
      [
        "a launcher container of another command",
        { before: [outer, container({ ...candidateSpec, argv: ["update", "finish"] })] },
        "is no running launcher container of this instance",
      ],
      [
        "a launcher container of another release",
        { before: [outer, container({ ...candidateSpec, release: `sha256:${"b".repeat(64)}` })] },
        `runs release sha256:${"b".repeat(64)}`,
      ],
      [
        "a launcher container that started before the apply",
        { before: [outer, container({ ...candidateSpec, startedAt: "2026-12-13T11:59:00Z" })] },
        "started before this apply",
      ],
      [
        "a launcher container the apply did not follow",
        { observed: [observedLine(outer)] },
        "was not followed by this apply",
      ],
      [
        "the container of an attempt the agent launched",
        { attempt: { launchedBy: "cli" } },
        "is not the first attempt of a host apply",
      ],
      [
        "an apply that ended before it could be killed",
        { progress: { outcome: "committed" } },
        "ended committed before it could be killed",
      ],
    ])("does not kill %s", (_, input, message) => {
      const { stdout, read } = kill(input);
      expect(stdout).toContain("fail: ");
      expect(stdout).toContain(message);
      expect(stopped(read("docker-calls"))).toEqual([]);
    });

    it("does not kill an apply that left its soak while its container was checked", () => {
      const { stdout, read } = kill({ progressLater: { outcome: "committed" } });
      expect(stdout).toContain("left its soak before it could be killed: ended committed");
      expect(stopped(read("docker-calls"))).toEqual([]);
    });

    it("gives up when the apply does not reach its soak in time", () => {
      const { stdout, read } = kill({ progress: { phase: "replacing" }, timeoutSeconds: 60 });
      expect(stdout).toContain(`fail: the apply of ${release} did not reach its soak within 60s`);
      expect(stopped(read("docker-calls"))).toEqual([]);
    });

    it("gives up when the apply ends before its soak", () => {
      const { stdout, read } = kill({ progress: { phase: "replacing" }, applyEnded: true });
      expect(stdout).toContain(`fail: the apply of ${release} ended with status 1 before its soak`);
      expect(stopped(read("docker-calls"))).toEqual([]);
    });
  });

  const operationKey = "opk1_hostApplyKilled0000001";
  const lease = (change: object = {}) => ({
    leaseId: attemptRecord.leaseId,
    owner: { executor: "host-cli", principal: "host", operationKey },
    ownerKind: "release.apply",
    targets: ["api", "cli"],
    state: "held",
    children: [],
    ...change,
  });

  describe("the killed update before its finish", () => {
    function held(input: { status?: string; leases?: object[] } = {}) {
      return withFakes({
        files: {
          [`${updateDir}/attempt-1.json`]: JSON.stringify(attemptRecord),
          "state/leases/leases.json": JSON.stringify({
            version: 1,
            leases: input.leases ?? [lease()],
          }),
        },
        env: {
          STATUS:
            input.status ??
            `Update ${updateId}: update-smoke-r1 to ${release}\nOutcome: none recorded, phase soaking\nNewest attempt: apply, launched by host-cli`,
        },
        prelude: `launcher_cli() { echo "$*" >>"$work/launcher-cli"; printf '%s\\n' "$STATUS"; }`,
        command: `assert_killed_apply_held ${updateId}; echo "key $killed_operation_key"`,
      });
    }

    it("is open without an outcome while the killed attempt's lease is held", () => {
      const { stdout, read } = held();
      expect(read("launcher-cli").trim()).toBe("update status");
      expect(stdout).toContain(`key ${operationKey}\nstatus 0`);
    });

    it.each<[string, Parameters<typeof held>[0]]>([
      [
        "a closed update",
        { status: `No update is open.\nThe last update ${updateId} ended committed.` },
      ],
      [
        "an update with an outcome",
        {
          status: `Update ${updateId}: update-smoke-r1 to ${release}\nOutcome: partial, phase soaking`,
        },
      ],
      ["a released lease", { leases: [] }],
      ["a settled lease", { leases: [lease({ state: "settled" })] }],
      ["a lease of another kind", { leases: [lease({ ownerKind: "release.finish" })] }],
    ])("fails on %s", (_, input) => {
      expect(held(input).stdout).toContain("fail: ");
    });
  });

  describe("the finish of the killed update", () => {
    const finishContainer = container({
      id: ids.finish,
      image: helperImageId,
      argv: ["update", "finish"],
      launcherImage: candidateImage,
    });
    const otherFinish = container({
      id: "9a".repeat(32),
      image: helperImageId,
      argv: ["update", "finish"],
      launcherImage: candidateImage,
      instance: otherInstance,
    });
    const secondAttempt = {
      version: 1,
      updateId,
      attemptId: "8d3f4a5b-6e7d-4c8b-a099-887766554433",
      mode: "finish",
      leaseId: "9e4a5b6c-7f8e-4d9c-b1a0-998877665544",
      leaseChild: null,
      launchedBy: "host-cli",
      launcherContainerId: ids.finish,
    };
    const finished = [
      `Took over the lease of the interrupted attempt ${operationKey}`,
      `The finish of update ${updateId} ended committed.`,
    ].join("\n");

    function finish(
      input: {
        output?: string;
        code?: number;
        second?: object | null;
        third?: boolean;
        leases?: object[];
        audit?: object[];
      } = {},
    ) {
      return withFakes({
        before: [otherFinish],
        started: [finishContainer],
        files: {
          // The committed generation names the candidate's image for the CLI.
          "state/ops-agent/configuration/current/cli-image": `${candidateImage}\n`,
          [`${updateDir}/attempt-1.json`]: JSON.stringify(attemptRecord),
          ...(input.second === null
            ? {}
            : {
                [`${updateDir}/attempt-2.json`]: JSON.stringify({
                  ...secondAttempt,
                  ...input.second,
                }),
              }),
          ...(input.third
            ? { [`${updateDir}/attempt-3.json`]: JSON.stringify(secondAttempt) }
            : {}),
          "state/leases/leases.json": JSON.stringify({ version: 1, leases: input.leases ?? [] }),
          "state/ops-agent/control-audit.jsonl": lines(input.audit ?? [startEntry]),
        },
        env: {
          OUTPUT: input.output ?? finished,
          CODE: String(input.code ?? 0),
          NAME: "finish-migration",
          SEEN: ids.finish,
          EXIT_IDS: ids.finish,
        },
        prelude: `killed_operation_key=${operationKey}`,
        command: `finish_killed_apply migration ${release} ${updateId}`,
      });
    }

    it("takes over the killed attempt's lease and commits in its own launcher container", () => {
      const { stdout, read } = finish();
      expect(stdout).toContain("status 0");
      expect(read("launcher-args").trim()).toBe("update finish");
      expect(read("launchers-finish-migration").trim()).toBe(observedLine(finishContainer));
      expect(stopped(read("docker-calls"))).toEqual([]);
    });

    it.each<[string, Parameters<typeof finish>[0]]>([
      ["a failed finish", { code: 1 }],
      ["no take-over", { output: finished.split("\n")[1] }],
      [
        "the take-over of another lease",
        { output: finished.replace(operationKey, "opk1_someOtherOperation00001") },
      ],
      ["a finish that did not commit", { output: finished.replace("committed.", "partial.") }],
      ["no second attempt", { second: null }],
      ["a third attempt", { third: true }],
      ["a second attempt of another mode", { second: { mode: "resolve" } }],
      [
        "a second attempt in the killed container",
        { second: { launcherContainerId: ids.candidate } },
      ],
      [
        "a second attempt in a container the finish did not start",
        { second: { launcherContainerId: "9a".repeat(32) } },
      ],
      ["a second attempt under the killed lease", { second: { leaseId: attemptRecord.leaseId } }],
      ["the killed attempt's lease left", { leases: [lease()] }],
      [
        "the finish's lease left",
        { leases: [lease({ leaseId: secondAttempt.leaseId, ownerKind: "release.finish" })] },
      ],
      ["an audited end of the killed apply", { audit: [startEntry, endEntry("committed")] }],
      ["no audited start of the killed apply", { audit: [] }],
    ])("fails on %s", (_, input) => {
      const { stdout } = finish(input);
      expect(stdout).toContain("fail: ");
      expect(stdout).not.toContain("status 0");
    });
  });

  describe("the cases' applies", () => {
    it("name the outcome each apply must end with", () => {
      const calls: Record<string, string> = {
        happy: 'update_apply happy "$release" "$digest" committed\n',
        unhealthy:
          'update_timeout_seconds=600 update_apply unhealthy "$release" "$digest" rolled_back\n',
        migration: 'update_apply migration "$release" "$digest" killed &\n',
        failing_migration: 'update_apply failing-migration "$release" "$digest" contained\n',
        slow_migration:
          'update_timeout_seconds=1800 update_apply slow-migration "$release" "$digest" committed\n',
        unhealthy_after_migration:
          'update_timeout_seconds=1500 update_apply after-migration "$release" "$digest" partial backup\n',
        definition_change: 'update_apply definition-change "$release" "$digest" committed\n',
        postgres_major: 'update_apply postgres-major "$release" "$digest" committed\n',
        real_previous_release: 'update_apply real-previous "$release" "$digest" committed\n',
        upgrade_with_incompatible_extension:
          'update_apply incompatible "$release" "$digest" committed\n',
      };
      for (const [name, call] of Object.entries(calls))
        expect(caseBody(script, name), name).toContain(call);
      // No caller turns an apply's failure, or its hang, into its own success.
      expect(script).not.toMatch(/\bif [^\n]*update_apply /);
      expect(script).not.toMatch(/update_apply [^\n]*\|\|/);
    });

    const reached = (name: string) => `${name}() { echo "reached ${name}" >>"$work/calls"; }`;
    const caseStubs = [
      "install_release_one() { :; }",
      "add_foreign_journal_rows() { :; }",
      "publish_release() { :; }",
      "make_release_with_migration() { migration_head_when=1; }",
      "stop_api() { :; }",
      `check_update() { echo "${release} ${digest}"; }`,
      "current_generation() { echo generation-1; }",
      `image_id_of() { echo "${runningImageId}"; }`,
      ...[
        "assert_stack_healthy",
        "assert_release_images",
        "assert_last_update_outcome",
        "assert_open_update_outcome",
        "assert_foreign_journal_rows",
        "assert_killed_apply_held",
        "finish_killed_apply",
        "recreate_order",
      ].map(reached),
    ].join("\n");

    it.each([
      ["happy", "happy", 1200],
      ["unhealthy", "unhealthy", 600],
      ["failing_migration", "failing-migration", 1200],
      ["unhealthy_after_migration", "after-migration", 1500],
    ])("fail the %s case when its apply hangs", (name, apply, seconds) => {
      const { stdout, read } = withFakes({
        before: [otherApply],
        started: [outer, candidate],
        env: { TIMEOUT_CODE: "124", NAME: apply, SEEN: `${ids.outer} ${ids.candidate}` },
        prelude: caseStubs,
        command: `case_${name}`,
      });
      expect(stdout).toContain(
        `fail: openmapx update apply --release-id ${release} --digest ${digest}`,
      );
      expect(stdout).toContain(`did not finish within ${seconds}s`);
      expect(read("calls")).not.toContain("reached");
    });

    it("stops a stalled revert through the same bounded launcher and leaves other instances alone", () => {
      const revert = container({ ...candidateSpec, argv: ["update", "revert", "--yes"] });
      const { stdout, read } = withFakes({
        before: [otherApply],
        started: [revert],
        env: { TIMEOUT_CODE: "124", NAME: "revert-after-migration", SEEN: ids.candidate },
        command: `revert_after_migration ${release}`,
      });
      expect(stdout).toContain("fail: openmapx update revert --yes did not finish within");
      expect(stopped(read("docker-calls"))).toEqual([`stop --time 120 ${ids.candidate}`]);
    });

    it("fail the migration case when its apply ends before it is killed", () => {
      const { stdout, read } = withFakes({
        prelude: `${caseStubs}
          expected_image_id() { echo candidate; }
          update_apply() {
            echo "apply $*" >>"$work/calls"
            /bin/sleep 0.15
            : >"$work/update-migration.log"
            exit 1
          }`,
        command: "set -euo pipefail; case_migration",
      });
      expect(stdout).toContain(`fail: the apply of ${release} ended with status 1 before its soak`);
      expect(read("calls")).toContain(`apply migration ${release} ${digest} killed`);
      expect(read("calls")).not.toContain("reached");
    });

    it("kill the migration case's apply in its soak and finish it through the launcher", () => {
      const body = caseBody(script, "migration");
      const order = [
        "\n  stop_api\n",
        "< <(check_update)",
        'update_apply migration "$release" "$digest" killed &',
        'kill_apply_while_soaking migration "$release" "$digest" "$since" "$apply"',
        'wait "$apply"',
        'assert_killed_apply_held "$killed_update_id"',
        'finish_killed_apply migration "$release" "$killed_update_id"',
        "assert_stack_healthy",
        'assert_release_images "$release"',
        "assert_last_update_outcome committed",
        '"$(database_migration_head)" == "$migration_head_when"',
        "to_regclass('public.update_smoke_migration')",
      ];
      const positions = order.map((part) => body.indexOf(part));
      for (const [index, part] of order.entries())
        expect(positions[index], part).toBeGreaterThan(
          index === 0 ? -1 : (positions[index - 1] ?? 0),
        );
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
