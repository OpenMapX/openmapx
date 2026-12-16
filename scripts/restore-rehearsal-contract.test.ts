import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createCatalogPinSet } from "../packages/core/src/catalog-pins/generation";
import {
  decodeLegacyPin,
  gbfsPinSchema,
  transitousPinSchema,
} from "../packages/core/src/catalog-pins/schemas";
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

function runFixture(body: string, mode: string) {
  const dir = mkdtempSync(resolve(tmpdir(), "restore-launcher-"));
  try {
    return spawnSync(
      "bash",
      [
        "-c",
        `source scripts/ci/restore-rehearsal.sh
work="$1/work"
old_dir="$1/old"
new_dir="$1/new"
mode="$2"
mkdir -m 0700 "$work" "$old_dir" "$new_dir"
sudo() { exit 90; }
docker() { exit 91; }
curl() { exit 92; }
pnpm() { exit 93; }
${body}`,
        "rehearsal",
        dir,
        mode,
      ],
      { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("restore rehearsal", () => {
  it("installs the private proxy rules only on the source and probes both deployments", () => {
    expect(script.match(/^ {2}seed_proxy_rules$/gm)).toHaveLength(1);
    expect(script).toMatch(
      /seed_proxy_rules\n[\s\S]*logged render [^\n]*\n[\s\S]*assert_proxy_rules "\$old_uid"/,
    );
    expect(script).toMatch(/rehearsal_assert_restored\(\)[\s\S]*assert_proxy_rules "\$\(id -u\)"/);
  });

  it.each(["success", "open", "locked", "missing-header", "offline"])(
    "requires a protected request and the static middleware after recovery (%s)",
    (mode) => {
      const result = runFixture(
        `
fail() { echo "$*"; exit 18; }
curl() {
  [[ "$*" == *"https://localhost/openmapx-recovery-check"* && "$*" != *"--location"* ]] || exit 92
  [[ "$mode" != offline ]] || return 7
  if [[ "$*" != *"--user"* ]]; then
    if [[ "$mode" == open ]]; then echo 302; else echo 401; fi
    return
  fi
  while [[ "$1" != "--dump-header" ]]; do shift; done
  if [[ "$mode" != missing-header ]]; then echo "X-Recovery-Rule: restored" >"$2"; fi
  if [[ "$mode" == locked ]]; then echo 401; else echo 302; fi
}
assert_proxy_access`,
        mode,
      );
      expect(result.status, result.stdout + result.stderr).toBe(mode === "success" ? 0 : 18);
    },
  );

  it("seeds only the original host before startup and checks both hosts around the scheduled backup", () => {
    const install = script.slice(
      script.indexOf("rehearsal_install_old_instance()"),
      script.indexOf("rehearsal_start_minio()"),
    );
    expect(install).toMatch(
      /openmapx init \.[\s\S]*seed_operator_inputs[\s\S]*openmapx compose up[\s\S]*assert_operator_inputs/,
    );
    // The agent must acquire the MOTIS lease before it serves health checks.
    expect(install.slice(0, install.indexOf("assert_operator_inputs"))).not.toContain(
      "openmapx services start",
    );
    expect(script.match(/^ {2}seed_operator_inputs$/gm)).toHaveLength(1);
    expect(install).toMatch(
      /assert_operator_inputs[^\n]*\n[^\n]*rm -- [^\n]*transitous\.lock\.json[^\n]*gbfs-catalog\.lock\.json/,
    );
    expect(script).toMatch(
      /--stop-after-swap[\s\S]*record_interrupted_inputs[\s\S]*restored_compose up[\s\S]*--resume --yes/,
    );
    expect(script).toMatch(/rehearsal_seed_data\(\)[^}]*seed_search_marker/);
    expect(script).toMatch(
      /rehearsal_assert_restored\(\)[\s\S]*assert_operator_inputs[\s\S]*assert_search_omitted/,
    );
  });

  it.each([
    "success",
    "no-bootstrap",
    "different-id",
    "transitous",
    "gbfs",
    "old-operation",
    "old-commit",
    "pending",
    "dangling-pending",
    "receipt",
    "execution",
    "invalid-pointer",
    "rewritten",
    "overlay",
    "linked-overlay",
    "public",
    "wrong-uid",
  ])("checks the selected pair and private feed through the deployment mounts (%s)", (mode) => {
    const pair = createCatalogPinSet(
      decodeLegacyPin(Buffer.from(read("infra/docker/transitous.lock.json")), transitousPinSchema),
      decodeLegacyPin(Buffer.from(read("infra/docker/gbfs-catalog.lock.json")), gbfsPinSchema),
    );
    const result = runFixture(
      `select_old_instance
old_uid="$(id -u)"
umask 077
mkdir -p "$old_dir/infra/docker/data" "$new_dir/infra/docker/data/overrides"
sudo() {
  [[ "$1 $2" == "-n install" && "\${!#}" == "$old_dir/infra/docker/"* ]] || exit 10
  shift 2
  [[ "$*" == *"-o omxold -g omxold"* ]] || exit 11
  local args=()
  while (($#)); do
    case "$1" in
      -o|-g) shift 2 ;;
      *) args+=("$1"); shift ;;
    esac
  done
  install "\${args[@]}"
}
running_service_container() { echo "$1"; }
docker() {
  if [[ "$*" == "exec data-manager cat /data/overrides/feeds-overlay.json" ]]; then
    cat "$instance_dir/infra/docker/data/overrides/feeds-overlay.json"
  else
    [[ "$1 $2 $3" == "exec -i --workdir" && "$4" == "$instance_dir/infra/docker" && "$5 $6" == "ops-agent node" ]] || exit 12
    (cd "$4" && shift 5 && "$@")
  fi
}
seed_operator_inputs
for lock in transitous.lock.json gbfs-catalog.lock.json; do
  cmp "$root/infra/docker/$lock" "$old_dir/infra/docker/$lock"
  [[ ! -e "$new_dir/infra/docker/$lock" ]] || exit 13
done
select_pair() {
  local pins="$instance_dir/infra/docker/catalog-pins"
  mkdir -p "$pins/generations"
  node - "$pins" "$1" "$2" <<'JS'
const fs = require("node:fs");
const [dir,host,mode] = process.argv.slice(2);
const pair = ${JSON.stringify(pair)};
if (mode === "different-id") pair.generationId = "a".repeat(64);
if (mode === "transitous" || mode === "gbfs") pair[mode].lockedBy = "changed";
const pointer = {
  version: 1, generationId: pair.generationId, fingerprint: "b".repeat(64),
  committedAt: "2026-10-30T00:19:48.555Z",
  operationKey: "opk1_" + (mode === "old-operation" ? "old" : host).repeat(8),
  commitId: host === "old" || mode === "old-commit" ? "05719707-2a6e-4250-bf76-27a790e7913e" : "fcf252c5-5e1e-49fb-96b6-b7987ff68a3c"
};
if (mode === "invalid-pointer") delete pointer.fingerprint;
fs.writeFileSync(dir + "/current.json", JSON.stringify(pointer));
fs.writeFileSync(dir + "/generations/" + pair.generationId + ".json", JSON.stringify(pair));
JS
}
if [[ "$mode" != no-bootstrap ]]; then select_pair old original; fi
echo "check original"
assert_operator_inputs "$old_uid"
select_new_instance
select_pair new "$mode"
dest="$new_dir/infra/docker"
cp "$old_dir/infra/docker/data/overrides/feeds-overlay.json" "$dest/data/overrides/"
echo "check restored"
record_interrupted_inputs
case "$mode" in
  pending) echo '{}' >"$dest/catalog-pins/pending.json" ;;
  dangling-pending) ln -s missing "$dest/catalog-pins/pending.json" ;;
  receipt) dir="$dest/state/ops-agent/control/catalog-commits"; mkdir -p "$dir"; echo '{}' >"$dir/initialization-$old_catalog_operation.json" ;;
  execution) dir="$dest/state/ops-agent/control/executions"; mkdir -p "$dir"; echo '{}' >"$dir/$old_catalog_operation.json" ;;
  rewritten) echo >>"$dest/catalog-pins/current.json" ;;
  overlay) echo '{}' >"$dest/data/overrides/feeds-overlay.json" ;;
  linked-overlay) ln "$dest/data/overrides/feeds-overlay.json" "$dest/extra-copy.json" ;;
  public) chmod 0644 "$dest/catalog-pins/current.json" ;;
esac
uid="$(id -u)"
if [[ "$mode" == wrong-uid ]]; then uid=$((uid + 1)); fi
assert_operator_inputs "$uid"`,
      mode,
    );
    expect(result.stdout, result.stderr).toContain(
      mode === "no-bootstrap" ? "check original" : "check restored",
    );
    expect(result.status, result.stderr).toBe(mode === "success" ? 0 : 1);
  });

  it.each(["success", "retained", "lost-setting", "unseeded"])(
    "checks the generated marker and durable preference (%s)",
    (mode) => {
      const result = runFixture(
        `platform_sql() {
  local sql
  sql="$(cat)"
  if [[ "$sql" == *"CREATE TABLE osm_search.rehearsal_marker"* ]]; then
    [[ "$sql" == *"SET ROLE openmapx_data_manager"* && "$sql" == *"INSERT INTO osm_search.rehearsal_marker"* && "$sql" == *"INSERT INTO data_manager.ambient_places_setting"* ]] || exit 21
    if [[ "$mode" != unseeded ]]; then echo '1|t'; fi
  else
    [[ "$sql" == *"to_regclass('osm_search.rehearsal_marker') IS NULL"* && "$sql" == *"data_manager.ambient_places_setting"* ]] || exit 22
    case "$mode" in
      retained) echo 'f|t' ;;
      lost-setting) : ;;
      *) echo 't|t' ;;
    esac
  fi
}
seed_search_marker
echo seeded
assert_search_omitted`,
        mode,
      );
      expect(result.stdout.includes("seeded"), result.stderr).toBe(mode !== "unseeded");
      expect(result.status, result.stderr).toBe(mode === "success" ? 0 : 1);
    },
  );

  it.each(["success", "install-failure"])(
    "keeps settings private inside the old launcher's mount only during install (%s)",
    (mode) => {
      const result = runFixture(
        `select_old_instance
rehearsal_extension=fixture
download_acceptance_program() { :; }
node() { printf '%s\\n' 'instanceId=ignored' 'token=private fixture=value'; }
prepare_agent_registry_access() { :; }
sudo() {
  [[ "$1 $2 $3" == "-n -u omxold" && "$*" != *"private fixture"* ]] || exit 10
  shift 3
  [[ "\${!#}" == "$old_dir/"* ]] || exit 11
  case "$1" in
    mktemp) "$@" | tee "$work/owner-paths" ;;
    sh) echo "\${!#}" >>"$work/owner-paths"; "$@" ;;
    rm) "$@" ;;
    *) exit 12 ;;
  esac
}
install_case_extension() {
  [[ "$#" == 5 && "$1 $2" == "fixture --set-file" && "$4" == --set-file ]] || exit 13
  [[ "$3" == "instanceId=$instance_dir/"* && "$5" == "token=$instance_dir/"* ]] ||
    fail "settings outside the old launcher mount"
  command node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const owned = fs.readFileSync(process.argv[1], "utf8").trim().split("\\n");
    for (const file of process.argv.slice(2)) {
      if (!owned.includes(file) || !owned.includes(path.dirname(file))) process.exit(14);
      if ((fs.statSync(file).mode & 0o777) !== 0o600 ||
          (fs.statSync(path.dirname(file)).mode & 0o777) !== 0o700) process.exit(14);
    }
  ' "$work/owner-paths" "\${3#*=}" "\${5#*=}"
  [[ "$(cat "\${3#*=}")" == rehearsal.example.org && "$(cat "\${5#*=}")" == "private fixture=value" ]] || exit 15
  echo "checked settings"
  [[ "$mode" != install-failure ]] || fail "install refused"
  extension_id=fixture
}
platform_sql() { echo 1; }
openssl() { echo fixture; }
trap '[[ -z "$(ls -A "$old_dir")" ]] || exit 16' EXIT
rehearsal_install_extension`,
        mode,
      );
      expect(result.stdout + result.stderr).not.toContain("private fixture");
      expect(result.stdout, result.stderr).toContain("checked settings");
      expect(result.status, result.stderr).toBe(mode === "success" ? 0 : 1);
      if (mode === "install-failure") expect(result.stderr).toContain("install refused");
    },
  );

  it.each(["success", "wrong-manifest", "decrypt-failure", "export-failure"])(
    "checks the imported scheduled backup through the rebuilt host's launcher (%s)",
    (mode) => {
      const result = runFixture(
        `select_new_instance
scheduled_backup=scheduled
manual_backup=manual
age_identity="$work/identity"
store="$new_dir/infra/docker/backups/scheduled"
mkdir -p "$store"
echo '{"name":"scheduled","revision":2}' >"$store/manifest.json"
timeout() {
  shift 2
  [[ "$PWD" == "$new_dir" && "$1" == "$new_launcher" && "$#" == 6 ]] || exit 20
  [[ "$2 $3 $4 $5" == "backup export scheduled --out" && "$6" == "$new_dir/"* && ! -e "$6" ]] || exit 21
  echo "launcher export"
  [[ "$mode" != export-failure ]] || return 1
  echo ciphertext >"$6"
}
age() {
  [[ "$1 $2" == "--decrypt --identity" && "$3" == "$age_identity" && "$(cat "$4")" == ciphertext ]] || exit 22
  echo "decrypt export" >&2
  cp "$store/manifest.json" "$work/manifest.json"
  if [[ "$mode" == wrong-manifest ]]; then echo '{"name":"scheduled","revision":1}' >"$work/manifest.json"; fi
  tar -cf - -C "$work" manifest.json
  [[ "$mode" != decrypt-failure ]]
}
rehearsal_export_restored_backup`,
        mode,
      );
      expect(result.stdout, result.stderr).toContain("launcher export");
      if (mode === "export-failure") expect(result.stderr).not.toContain("decrypt export");
      else expect(result.stderr).toContain("decrypt export");
      expect(result.status, result.stderr).toBe(mode === "success" ? 0 : 1);
    },
  );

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
      'grep -Fq "Sidecar verified" "$work/import-scheduled.log"',
      'grep -Fq "Sidecar verified" "$work/import-manual.log"',
      'rm -f "$import_dir/identity.txt"',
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
      "weekly-test",
    ]) {
      expect(script, fragment).toContain(fragment);
    }
  });

  it("applies the host age and hybrid recipient and verifies both after recovery", () => {
    expect(script).not.toContain("/api/admin/platform/configuration");
    expect(script).not.toContain("backupRecipients");
    expect(script).not.toContain("backupRetentionDays");
    const result = runFixture(
      `
age_recipient=age1pq1test
step() { :; }
edit_old_env() { "$@"; }
set_env() { echo "$1=$2"; }
logged() {
  [[ "$2 $3 $4" == "openmapx compose up" ]] || exit 21
  echo compose-up
}
assert_stack_healthy() { echo healthy; }
admin_header=test
api_ok() {
  case "$2 $3" in
    "GET /api/admin/services/backups") echo '{"retentionDays":14}' ;;
    "GET /api/admin/services/backups/status") echo '{"encryption":"on"}' ;;
    *) exit 26 ;;
  esac > "$work/response.json"
}
apply_backup_policy
`,
      "host-policy",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "RETENTION_BACKUP_DAYS=14",
      "BACKUP_RECIPIENTS=age1pq1test",
      "compose-up",
      "healthy",
    ]);
    expect(script).toContain("  apply_backup_policy\n  rehearsal_configure_target");
    expect(script.match(/^ {2}assert_backup_policy$/gm)).toHaveLength(2);
    expect(script).toContain('grep -Fxq "RETENTION_BACKUP_DAYS=$retention_days"');
    expect(script).toContain('grep -Fxq "BACKUP_RECIPIENTS=$age_recipient"');
    expect(script.slice(script.indexOf("rehearsal_main()"))).toMatch(
      /rehearsal_restore_instance\s+rehearsal_assert_restored\s+rehearsal_export_restored_backup\n/,
    );
  });

  it.each(["queued", "none", "failed", "unreadable", "enqueue-failed", "warning-unreadable"])(
    "settles the extension's follow-up Apply before choosing the backup time (%s)",
    (mode) => {
      const result = runFixture(
        `
step() { :; }
platform_sql() {
  local query
  query="$(cat)"
  if [[ "$query" == *"public.attention_item"* ]]; then
    [[ "$query" == *"capability-consumer-apply:data-manager"* ]] || exit 22
    case "$mode" in
      enqueue-failed) echo t ;;
      warning-unreadable) return 1 ;;
      *) echo f ;;
    esac
    return 0
  fi
  [[ "$query" == *"service.apply"* && "$query" == *"data-manager"* ]] || exit 20
  case "$mode" in
    unreadable) return 1 ;;
    none|enqueue-failed|warning-unreadable) return 0 ;;
    *) echo consumer-job ;;
  esac
}
wait_for_job() {
  [[ "$1" == consumer-job ]] || exit 21
  echo wait
  [[ "$mode" != failed ]] || fail "apply failed"
}
date() {
  echo clock >&2
  case "$*" in
    *+%s) echo 120 ;;
    *+%H:%M) echo 00:04 ;;
    *) echo 1970-01-01T00:04:00.000Z ;;
  esac
}
apply_backup_schedule() { echo "schedule $1"; exit 0; }
rehearsal_scheduled_backup
`,
        mode,
      );
      if (mode !== "queued" && mode !== "none") {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(mode === "failed" ? "apply failed" : "Data Manager");
        if (mode === "enqueue-failed") expect(result.stderr).toContain("could not be queued");
        expect(result.stderr).not.toContain("clock");
        expect(result.stdout).not.toContain("schedule");
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe(
          mode === "none" ? "schedule 00:04" : "wait\nschedule 00:04",
        );
      }
    },
  );

  it.each(["", "101.000000"])("refuses a missing or changed backup origin (%s)", (value) => {
    const result = runFixture(
      `
backup_origin=100.000000
platform_sql() { echo "$mode"; }
api_ok() { echo '{"scheduleTime":"23:56","scheduleEnabled":true,"verifyWeekly":true}' > "$work/response.json"; }
assert_backup_schedule 23:56
`,
      value,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("backup schedule origin");
  });

  it("sets the slot on the host and waits for the restarted API to adopt it", () => {
    const result = runFixture(
      `
mkdir -p "$old_dir/infra/docker"
printf 'BACKUPS_SCHEDULE_TIME=03:00\nBACKUPS_KEEP_LOCAL=3\n' > "$old_dir/infra/docker/.env"
env_file="$work/unrelated"
sudo() {
  [[ "$1 $2" == "-n install" ]] || exit 90
  cp "$9" "\${10}"
}
logged() {
  [[ "$2 $3 $4 $5" == "openmapx services start api" ]] || exit 21
  grep -Fxq 'BACKUPS_SCHEDULE_TIME=23:56' "$old_dir/infra/docker/.env" || exit 22
  grep -Fxq 'BACKUPS_KEEP_LOCAL=3' "$old_dir/infra/docker/.env" || exit 23
  [[ "$env_file" == "$work/unrelated" && ! -e "$work/old.env" ]] || exit 24
  echo start-api
}
assert_stack_healthy() { echo healthy; }
admin_header=test
backup_origin=100.000000
platform_sql() {
  grep -q 'backup-schedule-origin' || exit 26
  echo "$backup_origin"
}
api_ok() {
  [[ "$2 $3" == "GET /api/admin/services/backups/status" ]] || exit 25
  echo status
  echo '{"scheduleTime":"23:56","scheduleEnabled":true,"verifyWeekly":true}' > "$work/response.json"
}
apply_backup_schedule 23:56
`,
      "schedule",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(["start-api", "healthy", "status"]);
    expect(script).toMatch(
      /backup_origin="\$\(read_backup_origin\)"[\s\S]*\n {2}create_admin_session/,
    );
    expect(script).not.toContain("backups.scheduleTime");
    expect(script).toContain('apply_backup_schedule "$scheduled_time"');
    expect(script).toContain('assert_backup_schedule "$scheduled_time"');
  });

  it.each(["ok", "late", "early", "missing", "duplicate", "failed", "one-failed", "unreadable"])(
    "requires one scheduled backup from competing host launches (%s)",
    (mode) => {
      const result = runFixture(
        `
date() { if [[ "$mode" == late ]]; then echo 181; else echo 120; fi; }
sleep() { [[ "$1" == 60 ]] && echo waited; }
openmapx() {
  [[ "$*" == "backup run-due" ]] || return 42
  echo run >>"$work/invocations"
  [[ "$mode" != failed ]]
}
# Which launcher fails is fixed, so the case does not depend on how the two race.
logged() {
  local name="$1"
  shift
  "$@" || return
  [[ "$mode" != one-failed || "$name" != daily-second ]]
}
platform_sql() {
  local sql
  sql="$(cat)"
  [[ "$sql" == *"public.admin_job"* && "$sql" == *"backup.schedule.run"* && "$sql" == *"1970-01-01T00:03:00.000Z"* ]] || return 49
  if [[ ! -e "$work/invocations" ]]; then
    if [[ "$mode" == early ]]; then echo 1; else echo 0; fi
    return
  fi
  case "$mode" in
    missing) echo 0 ;;
    duplicate) echo 2 ;;
    unreadable) return 1 ;;
    *) echo 1 ;;
  esac
}
run_scheduled_backup 180 1970-01-01T00:03:00.000Z
cat "$work/invocations"
`,
        mode,
      );
      if (mode === "ok" || mode === "late") {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim().split("\n")).toEqual(
          mode === "ok" ? ["waited", "run", "run"] : ["run", "run"],
        );
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("scheduled backup");
      }
    },
  );

  it("restores the scheduled backup of the slot it set after the seeding", () => {
    expect(script).toContain("date -u -d '-1 hour' +%H:%M");
    expect(script).toContain("job.payload?.slot === process.env.SLOT");
    expect(script).toContain('run_scheduled_backup "$slot_epoch" "$slot"');
    expect(script).toContain('wait_for_new_job backup.schedule.run "" 900 "$slot"');
    expect(script).toContain('".$scheduled_backup.omxbackup.age"');
  });

  it("leaves the weekly restore test of the scheduled backup to the host", () => {
    expect(script).not.toContain("BACKUPS_VERIFY_WEEKLY");
    expect(script).not.toMatch(/backups\/\$scheduled_backup\/verify/);
    expect(script).toContain("logged weekly-test openmapx backup run-due");
    expect(script).toMatch(
      /openmapx backup list --json >"\$work\/response\.json"[\s\S]*checks\?\.restoreTest \?\? \{\}\)\.ok === true/,
    );
  });

  it("takes the manual backup with the host command and waits for the instance's copy", () => {
    expect(script).toContain('logged manual-backup openmapx backup create --name "$manual_backup"');
    expect(script).not.toMatch(/POST \/api\/admin\/services\/backups[ '"]/);
    expect(script).toContain('wait_for_new_job backup.copy.run "$manual_backup" 900');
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
