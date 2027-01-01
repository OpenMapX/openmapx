import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };

const workflow = parse(
  readFileSync(resolve(root, ".github/workflows/install-smoke.yml"), "utf8"),
) as {
  on: {
    push: { branches: string[]; paths: string[] };
    schedule: { cron: string }[];
    pull_request: { paths: string[] };
  } & Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": unknown };
  jobs: Record<
    string,
    { permissions: Record<string, string>; "timeout-minutes": number; steps: Step[] }
  >;
};
const script = readFileSync(resolve(root, "scripts/ci/install-smoke.sh"), "utf8");

describe("install smoke workflow", () => {
  it("runs nightly and manually, and on main and pull requests only for the install path", () => {
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.on.push.paths).toContain("packages/cli/**");
    expect(workflow.on.pull_request.paths).toEqual(workflow.on.push.paths);
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.on).not.toHaveProperty("pull_request_target");
  });

  it("ties the acceptance lock to the host catalogue snapshot", () => {
    const lock = JSON.parse(
      readFileSync(join(root, "scripts/ci/extension-acceptance.json"), "utf8"),
    );
    const source = readFileSync(
      join(root, "apps/api/src/services/extension-catalog-sources.ts"),
      "utf8",
    );
    expect(lock.catalogCommit).toMatch(/^[a-f0-9]{40}$/);
    expect(source).toContain(`PINNED_CATALOG_COMMIT = "${lock.catalogCommit}"`);
    expect(lock.extensions.openconditions.acceptanceSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("holds read-only permissions and pinned actions", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    for (const job of Object.values(workflow.jobs)) {
      expect(job.permissions).toEqual({ contents: "read" });
      expect(job["timeout-minutes"]).toBeGreaterThan(0);
      for (const step of job.steps) {
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}( #.*)?$/);
        if (step.uses?.startsWith("actions/checkout@"))
          expect(step.with?.["persist-credentials"]).toBe(false);
      }
    }
  });

  it("runs the checked-in script", () => {
    const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
    expect(steps.some((step) => step.run === "bash scripts/ci/install-smoke.sh")).toBe(true);
    expect(statSync(resolve(root, "scripts/ci/install-smoke.sh")).mode & 0o111).not.toBe(0);
  });
});

describe.each(["install-smoke", "update-smoke"])("%s concurrency", (name) => {
  const { concurrency } = parse(
    readFileSync(resolve(root, `.github/workflows/${name}.yml`), "utf8"),
  ) as { concurrency: { group: string; "cancel-in-progress": string } };
  const run = (event_name: string, run_id: number, extra: Record<string, unknown> = {}) => ({
    github: {
      workflow: name,
      ref: "refs/heads/main",
      run_id,
      run_attempt: 1,
      event_name,
      event: {},
      ...extra,
    },
    format: (pattern: string, ...values: unknown[]) =>
      pattern.replace(/\{(\d+)\}/g, (_, n) => String(values[Number(n)])),
  });
  const evaluate = (value: string, context: unknown) =>
    value.replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
      String(runInNewContext(expression, context as object)),
    );
  const group = (context: unknown) => evaluate(concurrency.group, context);

  it("cancels only superseded pull-request runs", () => {
    expect(concurrency["cancel-in-progress"]).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a JS template
      "${{ github.event_name == 'pull_request' }}",
    );
    const pr = (run_id: number, number: number) =>
      run("pull_request", run_id, {
        ref: `refs/pull/${number}/merge`,
        event: { pull_request: { number } },
      });
    expect(group(pr(1, 7))).toBe(group(pr(2, 7)));
    expect(group(pr(1, 7))).not.toBe(group(pr(2, 8)));
  });

  it("lets a newer main push replace only the pending main run", () => {
    expect(group(run("push", 1))).toBe(group(run("push", 2)));
    expect(group(run("push", 1))).not.toBe(group(run("push", 2, { run_attempt: 2 })));
  });

  it("keeps nightly and manual runs out of the shared main group", () => {
    const main = group(run("push", 1));
    for (const event of ["schedule", "workflow_dispatch"]) {
      expect(group(run(event, 2))).not.toBe(main);
      expect(group(run(event, 2))).not.toBe(group(run(event, 3)));
    }
  });
});

describe("install smoke script", () => {
  it("generates every secret at random and never prints the environment", () => {
    for (const key of ["POSTGRES_PASSWORD", "BETTER_AUTH_SECRET", "MARTIN_DB_PASSWORD"])
      expect(script).toContain(`set_env_secret ${key}\n`);
    // Render generates the data-manager tokens, database role passwords and
    // the API's secrets key file.
    expect(script).not.toContain("DATA_MANAGER_AUTH_TOKEN");
    expect(script).not.toContain("OPENMAPX_SECRETS_KEY");
    expect(script).toContain("openssl rand -hex 32");
    expect(script).not.toMatch(
      /\bcat\b[^\n]*\.env|docker inspect[^\n]*\.Config\.Env|docker compose[^\n]* config\b/,
    );
  });

  it("checks in the api container that tini is PID 1 and accepts only the whole passing verdict", () => {
    const check = readFileSync(resolve(root, "scripts/smoke/installed-code-loading.mjs"), "utf8");
    expect(check).toContain('readFileSync("/proc/1/comm", "utf8")');
    expect(check).toMatch(/if \(init !== "tini"\)/);
    expect(check).toContain('reason: "pid 1 is not tini"');
    const assertion = script.slice(
      script.indexOf("assert_installed_code_loading() {"),
      script.indexOf("start_infrastructure() {"),
    );
    expect(assertion).toContain("< scripts/smoke/installed-code-loading.mjs | tail -n 1");
    expect(assertion).toContain(`[[ "$verdict" == '{"ok":true}' ]]`);
    expect(script).toMatch(/\n {2}assert_installed_code_loading\n/);
  });

  it("checks in the api container that the API can write its runtime directory", () => {
    const assertion = script.slice(
      script.indexOf("assert_installed_code_loading() {"),
      script.indexOf("start_infrastructure() {"),
    );
    expect(assertion).toContain(
      `docker exec "$api_container" sh -c 'test -w /var/lib/openmapx/runtime && test -s /var/lib/openmapx/runtime/boot-marker.json' ||\n    fail "the api cannot write its runtime directory"`,
    );
  });
});

/** Runs `body` in a shell that has sourced the install smoke script. */
function sourced(body: string, env: Record<string, string> = {}) {
  return spawnSync(
    "bash",
    ["-c", `source "$1"; ${body}`, "bash", resolve(root, "scripts/ci/install-smoke.sh")],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...env } },
  );
}

describe("shared smoke helpers", () => {
  it("keeps the shared HTTPS smoke listener off the runner proxy address", () => {
    const result = sourced(`
      infra=$(mktemp -d)
      trap 'rm -rf "$infra"' EXIT
      env_file="$infra/.env"
      touch "$infra/.env.example"
      pnpm() { :; }
      chmod() { :; }
      set_env_secret() { :; }
      step() { :; }
      INSTALL_SMOKE_STORE_EXTENSION=
      configure_environment
      grep '^TRAEFIK_HOST_PORT_443=' "$env_file"
    `);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("TRAEFIK_HOST_PORT_443=127.0.0.1:443");
  });

  it("reports listeners and publishers only on service start failure", () => {
    const doubles = `
      logged() { return "$start_result"; }
      assert_data_manager_status() { :; }
      sudo() { return 1; }
      ss() { echo "listener $*"; }
      docker() { echo "other  0.0.0.0:443->8443/tcp"; echo "unrelated  0.0.0.0:8080->80/tcp"; }
    `;
    const failed = sourced(doubles + "start_result=1; start_infrastructure");
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("listener -ltnp ( sport = :80 or sport = :443 )");
    expect(failed.stderr).toContain("other  0.0.0.0:443->8443/tcp");
    expect(failed.stderr).not.toContain("unrelated");
    expect(failed.stderr).toContain("services start failed");
    const ok = sourced(doubles + "start_result=0; start_infrastructure");
    expect(ok.status).toBe(0);
    expect(ok.stderr).toBe("");
    const missing = sourced("PATH=/missing; service_start_failed broken");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Install smoke check failed: broken");
  });

  it("keeps one definition of the administrator session", () => {
    const update = readFileSync(resolve(root, "scripts/ci/update-smoke.sh"), "utf8");
    expect(script).toContain("create_admin_session() {");
    expect(update).not.toContain("create_admin_session() {");
    expect(update).not.toMatch(/^admin_email=/m);
  });
  it("waits until a job has succeeded and fails on a failed one", () => {
    const ok = sourced(
      `admin_api() { echo '{"id":"j1","type":"backup.schedule.run","status":"succeeded"}'; }; wait_for_job j1 5`,
    );
    expect(ok.status).toBe(0);
    const bad = sourced(
      `admin_api() { echo '{"id":"j1","type":"backup.schedule.run","status":"failed"}'; }; wait_for_job j1 5`,
    );
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("job j1 (backup.schedule.run): failed");
  });
  it("gives up after the timeout", () => {
    const stuck = sourced(
      `admin_api() { echo '{"id":"j1","type":"backup.schedule.run","status":"running"}'; }; wait_for_job j1 1`,
    );
    expect(stuck.status).not.toBe(0);
    expect(stuck.stderr).toContain("job j1 (backup.schedule.run): running");
  });
  it("installs with the caller's options and leaves a failed install visible", () => {
    const run = sourced(
      `openmapx() { echo "args: $*"; }; install_extension https://example.org/extension.json --confirmation abc`,
    );
    expect(run.stdout).toContain(
      "args: ext install https://example.org/extension.json --confirmation abc",
    );
    expect(sourced("openmapx() { return 1; }; install_extension demo").status).not.toBe(0);
  });
  it("reads the confirmation fingerprint from the preview", () => {
    const run = sourced(
      `admin_cli() { return 1; }; openmapx() { printf '{\\n  "confirmation": "%s"\\n}\\n' "${"a".repeat(64)}"; }; extension_confirmation demo`,
    );
    expect(run.stdout.trim()).toBe("a".repeat(64));
    const line = sourced(
      `admin_cli() { return 1; }; openmapx() { echo "Grants: none"; echo "Confirmation: ${"b".repeat(64)}"; }; extension_confirmation demo`,
    );
    expect(line.stdout.trim()).toBe("b".repeat(64));
    const none = sourced(
      `admin_cli() { return 1; }; openmapx() { echo "nothing"; }; extension_confirmation demo`,
    );
    expect(none.stderr).toContain("ext preview printed no confirmation");
  });
  it("appends the session and the origin to every CLI call", () => {
    const run = sourced(`openmapx() { echo "$*"; }; cookie_file=/tmp/c; admin_cli ext list`);
    expect(run.stdout.trim()).toBe("ext list --session-file /tmp/c --api-origin https://localhost");
  });
  it("filters diagnostic extension images by the configured lifecycle extension instead of a hard-coded name", () => {
    const fakeDocker = `docker() {
      if [[ "$1" == "images" ]]; then
        printf 'REPOSITORY\\tTAG\\tDIGEST\\tIMAGE ID\\n'
        printf 'ghcr.io/example/demo-ext-worker\\t1.0\\tsha256:111\\taaa\\n'
        printf 'ghcr.io/example/custom-ext-api\\t1.0\\tsha256:222\\tbbb\\n'
        printf 'ghcr.io/example/openconditions-ingest\\t1.0\\tsha256:333\\tccc\\n'
        printf 'postgres\\t16\\tsha256:444\\tddd\\n'
      fi
    }; env_file=/nonexistent/.env; print_diagnostics`;

    const byId = sourced(fakeDocker, { INSTALL_SMOKE_LIFECYCLE_EXTENSION: "demo-ext" });
    expect(byId.status).toBe(0);
    expect(byId.stderr).toContain("ghcr.io/example/demo-ext-worker");
    expect(byId.stderr).not.toContain("openconditions-ingest");
    expect(byId.stderr).not.toContain("postgres");

    const byUrl = sourced(fakeDocker, {
      INSTALL_SMOKE_LIFECYCLE_EXTENSION:
        "https://raw.githubusercontent.com/example/custom-ext/main/extension.json",
    });
    expect(byUrl.status).toBe(0);
    expect(byUrl.stderr).toContain("ghcr.io/example/custom-ext-api");
    expect(byUrl.stderr).not.toContain("openconditions-ingest");
    expect(byUrl.stderr).not.toContain("postgres");

    const byCommitUrl = sourced(fakeDocker, {
      INSTALL_SMOKE_LIFECYCLE_EXTENSION:
        "https://raw.githubusercontent.com/example/custom-ext/0123456789abcdef0123456789abcdef01234567/extension.json",
    });
    expect(byCommitUrl.status).toBe(0);
    expect(byCommitUrl.stderr).toContain("ghcr.io/example/custom-ext-api");
    expect(byCommitUrl.stderr).not.toContain("openconditions-ingest");
  });
});

describe("extension cases behind their switches", () => {
  const cases = [
    {
      script: "install-smoke",
      name: "case_extension_lifecycle",
      variable: "INSTALL_SMOKE_LIFECYCLE_EXTENSION",
    },
    {
      script: "update-smoke",
      name: "case_upgrade_with_incompatible_extension",
      variable: "UPDATE_SMOKE_INCOMPATIBLE_EXTENSION",
    },
  ];

  it.each(cases)("calls $name only when $variable is set", ({ script: file, name, variable }) => {
    const source = readFileSync(resolve(root, `scripts/ci/${file}.sh`), "utf8");
    expect(source).toContain(`${name}() {`);
    // Every line that names the function, other than its definition and comments.
    const calls = source
      .split("\n")
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => new RegExp(`(^|[^a-z_"$])${name}\\b`).test(line))
      .filter(({ line }) => !line.includes(`${name}() {`) && !line.trimStart().startsWith("#"));
    expect(calls).toHaveLength(1);
    const lines = source.split("\n");
    const at = calls[0]?.index ?? -1;
    expect(lines[at - 1]?.trim()).toContain(`if [[ -n "\${${variable}:-}"`);
    expect(lines[at + 1]?.trim()).toBe("fi");
  });

  it.each(cases)("runs $variable on the step that runs $script", ({ script: file, variable }) => {
    const text = readFileSync(resolve(root, `.github/workflows/${file}.yml`), "utf8");
    const parsed = parse(text) as {
      jobs: Record<string, { steps: (Step & { env?: Record<string, unknown> })[] }>;
    };
    const steps = Object.values(parsed.jobs).flatMap((job) => job.steps);
    const run = steps.filter((step) => step.run === `bash scripts/ci/${file}.sh`);
    expect(run.length).toBeGreaterThan(0);
    if (file === "install-smoke") {
      expect(run.map((step) => step.env?.[variable])).toEqual([
        "$" +
          "{{ (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') && 'packed-examples' || '' }}",
      ]);
    } else {
      expect(run.some((step) => String(step.env?.[variable]).includes("openconditions"))).toBe(
        true,
      );
    }
    // No other step, and no workflow-wide value, turns the case on.
    expect(text.split(variable)).toHaveLength(run.length + 1);
  });

  it("observes the injected failure before offline disable, recovery and health checks", () => {
    const stubs = `
      extension_id=packed-examples
      postgis_query() { echo observatory; }
      wait_services_healthy() { echo "healthy $*"; }
      docker() { echo "docker $*" >&2; }
      openmapx() { echo "$*"; }
      installed_extension_field() { echo false; }
      curl() { echo 404; }
      admin_api() {
        case "$2" in
          /api/integrations/geocoding/geocode*) echo '[{"id":"sample-search:observatory","provider":"sample-search"}]' ;;
          /api/places/sample-search%3Aobservatory) echo '{"facts":[{"label":"Telescope","value":"Sample refractor"}]}' ;;
          /api/integrations/sample-overlay/items) echo '{"type":"FeatureCollection","features":[{"id":"observatory","geometry":{"type":"Point","coordinates":[13.405,52.52]}}]}' ;;
          /api/admin/integrations/sample-overlay) echo "$DETAIL" ;;
          /api/status) echo '{"unavailable":false,"services":[{"id":"postgresql","status":"up"},{"id":"redis","status":"up"}]}' ;;
          *) exit 1 ;;
        esac
      }
      exercise_packed_examples 2>&1`;
    const detail = {
      loadState: "failed",
      loadErrorPhase: "setup",
      loadError: "packed example refused startup",
    };
    const result = sourced(stubs, { DETAIL: JSON.stringify(detail) });
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout.match(/^(docker|ext|healthy) .+$/gm)).toEqual([
      "docker restart openmapx-api",
      "healthy api",
      "docker stop openmapx-api",
      "ext disable packed-examples --offline",
      "docker start openmapx-api",
      "healthy api",
      "ext recover packed-examples",
    ]);
    const unexpected = sourced(stubs, {
      DETAIL: JSON.stringify({ ...detail, loadError: "missing table" }),
    });
    expect(unexpected.status).not.toBe(0);
    expect(unexpected.stdout).toContain("Did not observe the injected setup failure");
    expect(unexpected.stdout).not.toContain("ext disable");
  });

  it("skips the lifecycle case without its switch and runs it after the fresh install with it", () => {
    // Every step that touches Docker or the checkout is replaced, the exit
    // trap included: the real one removes generated files under infra/docker.
    const stubs = `case_install() { echo install; }; case_retry_after_failed_start() { echo retry; };
       case_extension_lifecycle() { echo lifecycle; }; build_images() { :; }; pull_third_party_images() { :; };
       docker() { :; }; trap() { :; }; ignored_project_files() { :; }; env_file=/nonexistent/.env; main; rm -rf "$work"`;
    const install = sourced(stubs, { INSTALL_SMOKE_LIFECYCLE_EXTENSION: "" });
    expect(install.stdout).toContain("Install smoke check passed");
    expect(install.stdout).not.toContain("lifecycle");
    const withSwitch = sourced(stubs, { INSTALL_SMOKE_LIFECYCLE_EXTENSION: "demo" });
    expect(withSwitch.stdout.match(/^(install|lifecycle|retry)$/gm)).toEqual([
      "install",
      "lifecycle",
      "retry",
    ]);
  });

  it("reads an installed extension's state and the kept data from the API's answers", () => {
    const installed = JSON.stringify({
      extensions: [
        {
          id: "demo",
          enabled: false,
          disabledReason: "incompatible",
          components: [
            { kind: "service", componentId: "demo-tiles" },
            { kind: "integration", componentId: "demo-overlay" },
          ],
        },
      ],
    });
    const state = sourced(
      `admin_api() { cat <<'JSON'\n${installed}\nJSON\n}; installed_extension_field demo enabled; installed_extension_field demo disabledReason; installed_extension_field other enabled; extension_service_ids demo; installed_extension_ids`,
    );
    expect(state.stdout.trim().split("\n")).toEqual([
      "false",
      '"incompatible"',
      "absent",
      "demo-tiles",
      "demo",
    ]);
    const kept = sourced(
      `admin_api() { echo '{"retained":[{"extensionId":"demo"}]}'; }; retains_extension_data demo && echo kept; retains_extension_data other || echo none`,
    );
    expect(kept.stdout.trim().split("\n")).toEqual(["kept", "none"]);
    const attention = sourced(
      `admin_api() { echo '{"items":[{"key":"extension-incompatible:demo"}]}'; }; attention_has extension-incompatible:demo && echo raised; attention_has extension-incompatible:other || echo clear`,
    );
    expect(attention.stdout.trim().split("\n")).toEqual(["raised", "clear"]);
  });

  it("sends the data choice and the confirmation the commands require", () => {
    const install = readFileSync(resolve(root, "scripts/ci/install-smoke.sh"), "utf8");
    const update = readFileSync(resolve(root, "scripts/ci/update-smoke.sh"), "utf8");
    for (const script of [install, update]) {
      expect(script).toContain('openmapx ext remove "$extension_id"');
      expect(script).toContain('openmapx ext purge "$extension_id" --yes');
      expect(script).not.toContain("--remove-data");
    }
    expect(install).toContain('install_extension "$ext" --confirmation "$confirmation"');
  });

  it("skips optional disabled services when listing extension services", () => {
    const installed = JSON.stringify({
      extensions: [
        {
          id: "demo",
          enabled: true,
          disabledReason: null,
          components: [
            { kind: "service", componentId: "demo-main", enabled: true },
            { kind: "service", componentId: "demo-optional", enabled: false },
            { kind: "integration", componentId: "demo-overlay" },
          ],
        },
      ],
    });
    const out = sourced(
      `admin_api() { cat <<'JSON'\n${installed}\nJSON\n}; extension_service_ids demo`,
    );
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout.trim().split("\n")).toEqual(["demo-main"]);
  });
});

describe("store extension smoke case", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const evaluateWorkflowExpr = (value: string, context: unknown) =>
    value.replace(/\$\{\{(.*?)\}\}/g, (_, expression) =>
      String(runInNewContext(expression, context as object)),
    );

  it("declares workflow inputs, raises timeout by 30 minutes, and routes env vars by event", () => {
    const dispatch = workflow.on.workflow_dispatch as {
      inputs?: Record<
        string,
        { description?: string; type?: string; required?: boolean; default?: string }
      >;
    };
    expect(dispatch?.inputs?.store_extension).toMatchObject({
      type: "string",
      required: false,
      default: "openconditions",
    });
    expect(dispatch?.inputs?.store_extension_settings).toMatchObject({
      type: "string",
      required: false,
      default: "",
    });
    expect(dispatch?.inputs?.store_extension_settings?.description).toContain(
      "instanceId=smoke.example.org",
    );
    expect(dispatch?.inputs?.store_extension_settings?.description).toMatch(
      /instanceId.*other extensions/i,
    );
    expect(workflow.jobs["install-smoke"]?.["timeout-minutes"]).toBe(105);

    const runStep = workflow.jobs["install-smoke"]?.steps.find(
      (step) => step.run === "bash scripts/ci/install-smoke.sh",
    ) as (Step & { env?: Record<string, string> }) | undefined;
    expect(runStep?.env).toBeDefined();
    const extExpr = runStep?.env?.INSTALL_SMOKE_STORE_EXTENSION ?? "";
    const settingsExpr = runStep?.env?.INSTALL_SMOKE_STORE_EXTENSION_SETTINGS ?? "";

    expect(evaluateWorkflowExpr(extExpr, { github: { event_name: "schedule" }, inputs: {} })).toBe(
      "openconditions",
    );
    expect(
      evaluateWorkflowExpr(extExpr, {
        github: { event_name: "workflow_dispatch" },
        inputs: { store_extension: "https://example.org/extension.json" },
      }),
    ).toBe("https://example.org/extension.json");
    expect(
      evaluateWorkflowExpr(extExpr, {
        github: { event_name: "workflow_dispatch" },
        inputs: { store_extension: "" },
      }),
    ).toBe("openconditions");
    for (const event of ["push", "pull_request"]) {
      expect(evaluateWorkflowExpr(extExpr, { github: { event_name: event }, inputs: {} })).toBe("");
    }

    expect(
      evaluateWorkflowExpr(settingsExpr, { github: { event_name: "schedule" }, inputs: {} }),
    ).toBe("instanceId=smoke.example.org");
    expect(
      evaluateWorkflowExpr(settingsExpr, {
        github: { event_name: "workflow_dispatch" },
        inputs: { store_extension_settings: "" },
      }),
    ).toBe("instanceId=smoke.example.org");
    expect(
      evaluateWorkflowExpr(settingsExpr, {
        github: { event_name: "workflow_dispatch" },
        inputs: { store_extension_settings: "instanceId=custom.example.org" },
      }),
    ).toBe("instanceId=custom.example.org");
  });

  it("calls case_store_extension only behind INSTALL_SMOKE_STORE_EXTENSION right after case_install", () => {
    expect(script).toContain("case_store_extension() {");
    const lines = script.split("\n");
    const calls = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => /(^|[^a-z_"$])case_store_extension\b/.test(line))
      .filter(
        ({ line }) =>
          !line.includes("case_store_extension() {") && !line.trimStart().startsWith("#"),
      );
    expect(calls).toHaveLength(1);
    const at = calls[0]?.index ?? -1;
    const variable = "INSTALL_SMOKE_STORE_EXTENSION";
    expect(lines[at - 1]?.trim()).toBe(`if [[ -n "\${${variable}:-}" ]]; then`);
    expect(lines[at + 1]?.trim()).toBe("fi");

    const stubs = `case_install() { echo install; }; case_store_extension() { echo store; };
       case_extension_lifecycle() { echo lifecycle; }; case_retry_after_failed_start() { echo retry; };
       build_images() { :; }; pull_third_party_images() { :; };
       docker() { :; }; trap() { :; }; ignored_project_files() { :; }; env_file=/nonexistent/.env; main; rm -rf "$work"`;
    const skipped = sourced(stubs, {
      INSTALL_SMOKE_STORE_EXTENSION: "",
      INSTALL_SMOKE_LIFECYCLE_EXTENSION: "",
    });
    expect(skipped.stdout).toContain("Install smoke check passed");
    expect(skipped.stdout).not.toContain("store");

    const enabled = sourced(stubs, {
      INSTALL_SMOKE_STORE_EXTENSION: "demo",
      INSTALL_SMOKE_LIFECYCLE_EXTENSION: "other",
    });
    expect(enabled.stdout.match(/^(install|store|lifecycle|retry)$/gm)).toEqual([
      "install",
      "store",
      "lifecycle",
      "retry",
    ]);

    const directEmpty = sourced("case_store_extension", { INSTALL_SMOKE_STORE_EXTENSION: "" });
    expect(directEmpty.status, directEmpty.stderr).toBe(0);
    expect(directEmpty.stdout).toBe("");
  });

  it("enables martin with a generated password and expects it running only when INSTALL_SMOKE_STORE_EXTENSION is set", () => {
    const dir = mkdtempSync(join(tmpdir(), "store-ext-martin-test-"));
    scratch.push(dir);
    mkdirSync(join(dir, "infra/docker/secrets"), { recursive: true });
    copyFileSync(
      resolve(root, "infra/docker/.env.example"),
      join(dir, "infra/docker/.env.example"),
    );
    const runCase = (storeExt: string) => {
      const envPath = join(dir, "infra/docker/.env");
      rmSync(envPath, { force: true });
      const openmapxLog = join(dir, `openmapx-${storeExt ? "on" : "off"}.log`);
      const pullLog = join(dir, `pull-${storeExt ? "on" : "off"}.log`);
      const result = sourced(
        `
root=${JSON.stringify(dir)}
cd "$root"
pnpm() { :; }

openmapx() { printf '%s\\n' "$*" >> ${JSON.stringify(openmapxLog)}; }
manifest_image() { printf 'img/%s:1\\n' "$1"; }
docker() { printf '%s\\n' "$*" >> ${JSON.stringify(pullLog)}; }
printf 'expected:%s\\n' "\${expected_services[*]}"
pull_third_party_images
configure_environment
`,
        { INSTALL_SMOKE_STORE_EXTENSION: storeExt, GITHUB_ACTIONS: "1" },
      );
      const readIf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
      return {
        result,
        env: readIf(envPath),
        openmapx: readIf(openmapxLog),
        pull: readIf(pullLog),
      };
    };

    const off = runCase("");
    expect(off.result.status, off.result.stderr).toBe(0);
    expect(off.result.stdout).not.toMatch(/^expected:.*\bmartin\b/m);
    expect(off.pull).not.toContain("img/martin:1");
    expect(off.openmapx).not.toContain("services enable martin");
    expect(off.env).not.toMatch(/^MARTIN_DB_PASSWORD=/m);

    const on = runCase("demo-ext");
    expect(on.result.status, on.result.stderr).toBe(0);
    expect(on.result.stdout).toMatch(/^expected:.*\bmartin\b/m);
    expect(on.pull).toContain("pull --quiet img/martin:1");
    expect(on.openmapx).toContain("services enable martin");
    const martinPassword = on.env.match(/^MARTIN_DB_PASSWORD=(.*)$/m)?.[1];
    expect(martinPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(on.result.stdout).toContain(`::add-mask::${martinPassword}`);
  });

  /** Sets up a stubbed environment to exercise case_store_extension end to end without Docker. */
  function setupStoreExtensionHarness(options: {
    ext: string;
    settings?: string;
    curlFail?: boolean;
    digest?: string;
    manifestDigest?: string;
    missingRetainedAfterKeepData?: boolean;
    leakedRoleAfterRemoval?: boolean;
    leakedDatabaseAfterRemoval?: boolean;
    leakedExtensionVolumeAfterRemoval?: boolean;
    /** The service the lock names for the extension's own configuration. */
    configurationService?: string;
    acceptedUncertainCosts?: string[];
    previewUncertainCosts?: string[];
    /** How often the service refuses the preview before it is ready. */
    refusedPreviews?: number;
    /** Whether the program is from before extensions had a configuration to apply. */
    olderProgram?: boolean;
    applyFails?: boolean;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "store-ext-smoke-test-"));
    scratch.push(dir);
    const bin = join(dir, "bin");
    const work = join(dir, "work");
    const currentConfig = join(dir, "infra/docker/state/host/configuration/current");
    mkdirSync(bin, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(currentConfig, { recursive: true });
    writeFileSync(join(currentConfig, "docker-compose.generated.yml"), "services:\n  api: {}\n", {
      mode: 0o600,
    });
    const cookiePath = join(work, "session-cookie");
    writeFileSync(cookiePath, "better-auth.session_token=stub-token\n", { mode: 0o600 });

    const acceptanceSource = join(dir, "fixture-acceptance.mjs");
    const phasesLog = join(dir, "phases.log");
    writeFileSync(
      acceptanceSource,
      `import { appendFileSync, readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
const { values } = parseArgs({
  options: {
    settings: { type: "boolean" },
    ${options.olderProgram ? "" : 'configuration: { type: "boolean" },'}
    api: { type: "string" },
    "admin-cookie-file": { type: "string" },
    "compose-file": { type: "string" },
    phase: { type: "string" },
  },
  strict: true,
});
if (values.settings) {
  appendFileSync(${JSON.stringify(join(dir, "settings-ran"))}, "yes");
  process.stdout.write("programSetting=alpha,beta\\n");
  process.exit(0);
}
if (values.configuration) {
  const id = /(?:^| )instanceId=(\\S+)/.exec(process.env.INSTALL_SMOKE_STORE_EXTENSION_SETTINGS)?.[1];
  if (id) process.stdout.write(JSON.stringify({ instance: id, feeds: { demo: {} } }));
  process.exit(0);
}
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0") {
  console.error("NODE_TLS_REJECT_UNAUTHORIZED must be 0");
  process.exit(1);
}
if (values.api !== "https://localhost") {
  console.error("unexpected api: " + values.api);
  process.exit(1);
}
const cookieStat = statSync(values["admin-cookie-file"]).mode & 0o777;
const composeStat = statSync(values["compose-file"]).mode & 0o777;
const cookie = readFileSync(values["admin-cookie-file"], "utf8").trim();
const compose = readFileSync(values["compose-file"], "utf8");
if (cookieStat !== 0o600 || cookie !== "better-auth.session_token=stub-token") {
  console.error("invalid cookie file");
  process.exit(1);
}
if (composeStat !== 0o600 || !compose.includes("services:")) {
  console.error("invalid compose file");
  process.exit(1);
}
appendFileSync(${JSON.stringify(phasesLog)}, values.phase + "\\n");
`,
    );

    const digest =
      options.digest ?? createHash("sha256").update(readFileSync(acceptanceSource)).digest("hex");
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    writeFileSync(
      join(dir, "scripts/ci/extension-acceptance.json"),
      JSON.stringify({
        extensions: {
          "demo-ext": {
            version: "1.0.0",
            manifest: "https://releases.example.org/v1.0.0/extension.json",
            manifestSha256: "a".repeat(64),
            acceptanceSha256: digest,
            ...(options.configurationService
              ? {
                  configurationService: options.configurationService,
                  acceptedUncertainCosts: options.acceptedUncertainCosts,
                }
              : {}),
          },
        },
      }),
    );
    const curlLog = join(dir, "curl.log");
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(curlLog)}
${options.curlFail ? "exit 22\n" : ""}
out=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--output" ]]; then out="$arg"; fi
  prev="$arg"
done
if [[ -n "$out" ]]; then
  cp ${JSON.stringify(acceptanceSource)} "$out"
fi
exit 0
`,
      { mode: 0o755 },
    );

    const dockerLog = join(dir, "docker.log");
    const stateFile = join(dir, "state");
    writeFileSync(stateFile, "baseline");
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}
state="$(cat ${JSON.stringify(stateFile)})"
case "$1" in
  ps)
    if [[ "$*" == *"service=postgis"* ]]; then
      echo "postgis-ctr"
    elif [[ "$*" == *"service=demo-svc"* ]]; then
      [[ "$state" == "installed" ]] && echo "demo-svc-ctr"
    fi
    ;;
  inspect)
    echo "running healthy"
    ;;
  volume)
    if [[ "$*" == *"org.openmapx.extension="* ]]; then
      if [[ "$state" == "installed" || "$state" == "kept" ]]; then
        echo "openmapx_demo-vol"
      elif [[ "$state" == "removed" && ${options.leakedExtensionVolumeAfterRemoval ? "1" : "0"} == "1" ]]; then
        echo "stray_demo_vol"
      fi
    else
      echo "openmapx_pgdata"
      [[ "$state" == "installed" || "$state" == "kept" ]] && echo "openmapx_demo-vol"
    fi
    ;;
  network)
    echo "openmapx_default"
    [[ "$state" == "installed" ]] && echo "openmapx-community-demo-svc"
    ;;
  exec)
    if [[ "$*" == *"cat >/tmp/smoke-configuration.json"* ]]; then
      cat > ${JSON.stringify(join(dir, "applied-configuration.json"))}
    elif [[ "$*" == *"instance.js preview"* ]]; then
      echo x >> ${JSON.stringify(join(dir, "previews"))}
      if (( $(wc -l < ${JSON.stringify(join(dir, "previews"))}) <= ${options.refusedPreviews ?? 0} )); then
        exit 1
      fi
      echo '{"token":"1.${"c".repeat(64)}","capacity":{"uncertain":${JSON.stringify(options.previewUncertainCosts ?? [])}}}'
    elif [[ "$*" == *"instance.js apply"* ]]; then
      exit ${options.applyFails ? "1" : "0"}
    elif [[ "$*" == *"pg_roles"* ]]; then
      echo "openmapx_api"
      echo "postgres"
      if [[ "$state" == "installed" || "$state" == "kept" ]] || [[ "$state" == "removed" && ${options.leakedRoleAfterRemoval ? "1" : "0"} == "1" ]]; then
        echo "demo_role"
      fi
    elif [[ "$*" == *"pg_database"* ]]; then
      echo "openmapx"
      echo "postgres"
      echo "template0"
      echo "template1"
      if [[ "$state" == "installed" || "$state" == "kept" ]] || [[ "$state" == "removed" && ${options.leakedDatabaseAfterRemoval ? "1" : "0"} == "1" ]]; then
        echo "demo_db"
      fi
    elif [[ "$*" == *"pg_namespace"* ]]; then
      echo "extensions"
      echo "public"
      [[ "$state" == "installed" || "$state" == "kept" ]] && echo "demo_schema"
    fi
    ;;
esac
exit 0
`,
      { mode: 0o755 },
    );

    const cliLog = join(dir, "cli.log");
    const setFilesLog = join(dir, "set-files.log");
    const body = `
root=${JSON.stringify(dir)}
work=${JSON.stringify(work)}
cookie_file=${JSON.stringify(cookiePath)}
sleep() { :; }
wait_for_job() { :; }
admin_api() {
  local method="$1" path="$2" state
  state="$(cat ${JSON.stringify(stateFile)})"
  case "$path" in
    /api/admin/extensions/catalog/demo-ext)
      echo '{"id":"demo-ext","manifest":"https://releases.example.org/v1.0.0/extension.json","manifestSha256":"${options.manifestDigest ?? "a".repeat(64)}"}'
      ;;
    /api/admin/extensions/installed)
      if [[ "$state" == "installed" ]]; then
        echo '{"extensions":[{"id":"demo-ext","enabled":true,"components":[{"kind":"service","componentId":"demo-svc","enabled":true},{"kind":"service","componentId":"demo-opt","enabled":false}]}]}'
      else
        echo '{"extensions":[]}'
      fi
      ;;
    /api/admin/extensions/retained)
      if [[ "$state" == "kept" && ${options.missingRetainedAfterKeepData ? "0" : "1"} == "1" ]]; then
        echo '{"retained":[{"extensionId":"demo-ext"}]}'
      else
        echo '{"retained":[]}'
      fi
      ;;
    *)
      return 1
      ;;
  esac
}
admin_cli() { return 1; }
openmapx() {
  printf '%s\\n' "$*" >> ${JSON.stringify(cliLog)}
  case "$1 $2" in
    "ext preview")
      echo "Confirmation: ${"a".repeat(64)}"
      ;;
    "ext install")
      local prev=""
      for arg in "$@"; do
        if [[ "$prev" == "--set-file" ]]; then
          local k="\${arg%%=*}" f="\${arg#*=}"
          printf '%s=%s (mode %s)\\n' "$k" "$(cat "$f")" "$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")" >> ${JSON.stringify(setFilesLog)}
        fi
        prev="$arg"
      done
      echo "installed" > ${JSON.stringify(stateFile)}
      echo "Installed."
      ;;
    "ext remove") echo "kept" > ${JSON.stringify(stateFile)} ;;
    "ext purge") echo "removed" > ${JSON.stringify(stateFile)} ;;
  esac
}
case_store_extension
`;

    const result = sourced(body, {
      PATH: `${bin}:${process.env.PATH}`,
      INSTALL_SMOKE_STORE_EXTENSION: options.ext,
      INSTALL_SMOKE_ACCEPTANCE_SHA256: options.ext.startsWith("https://") ? digest : "",
      INSTALL_SMOKE_STORE_EXTENSION_SETTINGS: options.settings ?? "",
    });
    const readIf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
    return {
      result,
      settingsRan: existsSync(join(dir, "settings-ran")),
      phases: readIf(phasesLog).trim().split("\n").filter(Boolean),
      curl: readIf(curlLog),
      docker: readIf(dockerLog),
      cli: readIf(cliLog),
      setFiles: readIf(setFilesLog),
      configuration: readIf(join(dir, "applied-configuration.json")),
    };
  }

  it("runs install, keep-data reinstall, remove-data, acceptance phases and baseline checks for a catalogue id", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      settings: "instanceId=smoke.example.org secretToken=s3cr3tValue",
    });
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.phases).toEqual(["install", "reinstall", "removed"]);
    expect(run.cli.match(/^services recover-due$/gm)).toHaveLength(3);
    expect(run.curl).toContain("--fail --location --proto =https --proto-redir =https");
    expect(run.curl).toContain("--max-filesize 5000000");
    expect(run.curl).toContain("https://releases.example.org/v1.0.0/openmapx-acceptance.mjs");
    expect(run.cli).not.toContain("--set ");
    expect(run.cli).not.toContain("s3cr3tValue");
    expect(run.cli).toContain("ext remove demo-ext");
    expect(run.cli).toContain("ext purge demo-ext --yes");
    expect(run.setFiles).toContain("instanceId=smoke.example.org (mode 600)");
    expect(run.setFiles).toContain("secretToken=s3cr3tValue (mode 600)");
    expect(run.setFiles).toContain("programSetting=alpha,beta (mode 600)");
    expect(run.docker).toContain("PGOPTIONS=-c search_path=pg_catalog,pg_temp");
    expect(run.docker).toContain("pg_catalog.pg_database");
    expect(run.docker).toContain("network ls --format {{.Name}}");
    expect(run.docker).toContain("volume ls --format {{.Name}}");
  });

  it("previews and applies the program's configuration once, in the service the lock names", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      settings: "instanceId=smoke.example.org",
      configurationService: "demo-svc",
      refusedPreviews: 2,
    });
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.phases).toEqual(["install", "reinstall", "removed"]);
    expect(JSON.parse(run.configuration)).toMatchObject({ instance: "smoke.example.org" });
    const commands = run.docker.split("\n").filter((line) => line.includes("instance.js"));
    expect(commands).toEqual([
      ...Array.from(
        { length: 3 },
        () =>
          "exec demo-svc-ctr node dist/instance.js preview --file /tmp/smoke-configuration.json --json",
      ),
      `exec demo-svc-ctr node dist/instance.js apply --file /tmp/smoke-configuration.json --preview 1.${"c".repeat(64)} --reason install smoke --actor install-smoke`,
    ]);
  });

  it.each([
    { settings: "instanceId=smoke.example.org", applyFails: true, error: "was not applied" },
    { settings: "", error: "printed no configuration" },
  ])("stops before the checks when the configuration is not in force: $error", (options) => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      configurationService: "demo-svc",
      ...options,
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain(options.error);
    expect(run.phases).toEqual([]);
  });

  it("accepts only the uncertain costs reviewed for the test installation", () => {
    const options = {
      ext: "demo-ext",
      settings: "instanceId=smoke.example.org",
      configurationService: "demo-svc",
      acceptedUncertainCosts: ["large fixture"],
      previewUncertainCosts: ["large fixture"],
    };
    const accepted = setupStoreExtensionHarness(options);
    expect(accepted.result.status, accepted.result.stderr).toBe(0);
    expect(accepted.docker).toContain("--accept-uncertain-cost");
    const changed = setupStoreExtensionHarness({
      ...options,
      previewUncertainCosts: ["large fixture", "another source"],
    });
    expect(changed.result.status).not.toBe(0);
    expect(changed.result.stderr).toContain("unreviewed cost");
    expect(changed.docker).not.toContain("instance.js apply");
  });

  it("says that a pinned release from before the administration cannot pass, and installs nothing", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      settings: "instanceId=smoke.example.org",
      configurationService: "demo-svc",
      olderProgram: true,
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toMatch(
      /cannot pass yet: scripts\/ci\/extension-acceptance\.json pins demo-ext 1\.0\.0/,
    );
    expect(run.result.stderr).toContain("Wait for the next release of demo-ext");
    expect(run.cli).not.toContain("ext install");
    expect(run.phases).toEqual([]);
  });

  it("deduplicates settings by key so dispatcher settings override --settings lines", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      settings: "instanceId=smoke.example.org programSetting=dispatcherValue",
    });
    expect(run.result.status, run.result.stderr).toBe(0);
    const setLines = run.setFiles.trim().split("\n");
    const programLines = setLines.filter((line) => line.startsWith("programSetting="));
    // Two installs (initial + reinstall), each receiving programSetting once.
    expect(programLines).toEqual([
      "programSetting=dispatcherValue (mode 600)",
      "programSetting=dispatcherValue (mode 600)",
    ]);
    expect(run.setFiles).not.toContain("alpha,beta");
  });

  it("fails after removal when retained data is not listed", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      missingRetainedAfterKeepData: true,
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain("the kept data of demo-ext is not listed");
    expect(run.phases).toEqual(["install"]);
  });

  it("resolves a direct manifest HTTPS URL without calling the catalogue", () => {
    const run = setupStoreExtensionHarness({
      ext: "https://custom.example.org/releases/v2/extension.json",
      settings: "instanceId=rehearsal.example.org",
    });
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.phases).toEqual(["install", "reinstall", "removed"]);
    expect(run.curl).toContain("https://custom.example.org/releases/v2/openmapx-acceptance.mjs");
  });

  it("fails when a database role remains after purge", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      leakedRoleAfterRemoval: true,
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain("database roles did not return to baseline");
    expect(run.result.stderr).toContain("demo_role");
  });

  it("fails when a database remains after purge", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      leakedDatabaseAfterRemoval: true,
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain("databases did not return to baseline");
    expect(run.result.stderr).toContain("demo_db");
  });

  it("fails when an extension-labelled volume remains without the project label", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      leakedExtensionVolumeAfterRemoval: true,
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain("a volume of demo-ext is left");
  });

  it("truncates partial output before retrying fallback compose file readers", () => {
    const dir = mkdtempSync(join(tmpdir(), "store-ext-compose-copy-test-"));
    scratch.push(dir);
    const bin = join(dir, "bin");
    const currentConfig = join(dir, "infra/docker/state/host/configuration/current");
    const destination = join(dir, "compose-copy.yml");
    mkdirSync(bin, { recursive: true });
    mkdirSync(currentConfig, { recursive: true });
    writeFileSync(join(currentConfig, "docker-compose.generated.yml"), "placeholder\n", {
      mode: 0o600,
    });
    writeFileSync(
      join(bin, "cat"),
      `#!/bin/sh
printf 'partial-garbage\\n'
exit 1
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "sudo"),
      `#!/bin/sh
printf 'services:\\n  api: {}\\n'
exit 0
`,
      { mode: 0o755 },
    );
    const result = sourced(
      `root=${JSON.stringify(dir)}; copy_active_compose_file ${JSON.stringify(destination)}`,
      { PATH: `${bin}:${process.env.PATH}` },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(destination, "utf8")).toBe("services:\n  api: {}\n");
    expect(statSync(destination).mode & 0o777).toBe(0o600);
  });

  it.each([
    { ext: "demo-ext", digest: "0".repeat(64) },
    { ext: "demo-ext", manifestDigest: "b".repeat(64) },
    { ext: "https://example.org/extension.json", digest: "" },
  ])("blocks untrusted acceptance settings for $ext", (options) => {
    const run = setupStoreExtensionHarness(options);
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain("acceptance");
    expect(run.cli).toBe("");
    expect(run.settingsRan).toBe(false);
    expect(run.phases).toEqual([]);
  });

  it("fails when the acceptance program cannot be downloaded", () => {
    const run = setupStoreExtensionHarness({
      ext: "demo-ext",
      curlFail: true,
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain("could not download acceptance program");
  });

  it("refuses a non-HTTPS manifest URL", () => {
    const run = setupStoreExtensionHarness({
      ext: "http://insecure.example.org/extension.json",
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toContain("must use https://");
  });
});

describe("shared smoke helpers against a stub curl", () => {
  const password = "0123456789abcdef0123456789abcdef0123456789abcdef";
  const cookie = "stubSessionCookieValue.signature";
  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A curl that logs each argument, the contents of a `--header @file`, its
   * stdin when it sends a body, and the end of the call; writes a session
   * cookie into a `--cookie-jar`; and answers with $STUB_HTTP and the stub-body file
   * as curl does with `--fail-with-body` and `--write-out '%{stderr}%{http_code}'`.
   */
  function stubCurl() {
    const dir = mkdtempSync(join(tmpdir(), "smoke-helpers-test-"));
    scratch.push(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "curl.log");
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/bash
prev=""; data=0; writeout=0
for a in "$@"; do
  printf 'arg: %s\\n' "$a" >>"${log}"
  if [[ "$prev" == --header && "$a" == @* ]]; then
    printf 'header-file: %s\\n' "$(cat "\${a#@}")" >>"${log}"
  fi
  if [[ "$prev" == --cookie-jar ]]; then
    printf '#HttpOnly_localhost\\tFALSE\\t/\\tTRUE\\t0\\tbetter-auth.session_token\\t%s\\n' "${cookie}" >"$a"
  fi
  [[ "$a" == --data-binary || "$a" == --data ]] && data=1
  [[ "$a" == --write-out ]] && writeout=1
  prev="$a"
done
if ((data)); then printf 'stdin: %s\\n' "$(cat)" >>"${log}"; fi
echo "end" >>"${log}"
cat "${dir}/stub-body"
if [[ "$STUB_HTTP" == 000 ]]; then
  echo "curl: (7) Failed to connect to localhost port 443" >&2
  if ((writeout)); then printf 000 >&2; fi
  exit 7
fi
if ((STUB_HTTP >= 400)); then
  echo "curl: (22) The requested URL returned error: $STUB_HTTP" >&2
  if ((writeout)); then printf '%s' "$STUB_HTTP" >&2; fi
  exit 22
fi
if ((writeout)); then printf '%s' "$STUB_HTTP" >&2; fi
exit 0
`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "openssl"), `#!/bin/sh\necho ${password}\n`, { mode: 0o755 });
    writeFileSync(join(dir, "session-cookie"), `better-auth.session_token=${cookie}\n`, {
      mode: 0o600,
    });
    // The answer body goes through a file: Linux refuses a single environment
    // string over 128 KiB, and the large-body case exceeds that.
    const run = (body: string, answer: { http?: string; body?: string } = {}) => {
      writeFileSync(join(dir, "stub-body"), answer.body ?? "{}");
      return sourced(`cookie_file="${join(dir, "session-cookie")}"; work="${dir}"; ${body}`, {
        PATH: `${bin}:${process.env.PATH}`,
        STUB_HTTP: answer.http ?? "200",
      });
    };
    /** The calls curl received, each as its log lines. */
    const calls = () =>
      readFileSync(log, "utf8")
        .split("end\n")
        .filter(Boolean)
        .map((call) => call.split("\n").filter(Boolean));
    return { dir, run, calls };
  }

  it("declares JSON only with a body and passes the cookie by file", () => {
    const { run, calls } = stubCurl();
    const result = run(`admin_api GET /api/admin/thing; admin_api POST /api/admin/thing '{"a":1}'`);
    expect(result.status, result.stderr).toBe(0);
    const received = calls();
    expect(received).toHaveLength(2);
    const [get = [], post = []] = received;
    expect(get).toContain("arg: https://localhost/api/admin/thing");
    expect(get.some((line) => /content-type/i.test(line))).toBe(false);
    expect(get.some((line) => line.startsWith("stdin:"))).toBe(false);
    expect(post).toContain("arg: content-type: application/json");
    expect(post).toContain('stdin: {"a":1}');
    for (const call of [get, post]) {
      expect(call).toContain(`header-file: cookie: better-auth.session_token=${cookie}`);
      expect(call.filter((line) => line.startsWith("arg:")).join("\n")).not.toContain(cookie);
    }
  });

  it("creates the session without showing the password or the cookie, also under a trace", () => {
    const { dir, run, calls } = stubCurl();
    const result = run(`openmapx() { :; }; set -x; create_admin_session`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("+ read -r admin_password");
    for (const output of [result.stdout, result.stderr]) {
      expect(output).not.toContain(password);
      expect(output).not.toContain(cookie);
    }
    const received = calls();
    expect(received).toHaveLength(2);
    const [signUp = [], signIn = []] = received;
    expect(signUp).toContain("arg: https://localhost/api/auth/sign-up/email");
    expect(signIn).toContain("arg: https://localhost/api/auth/sign-in/email");
    expect(signIn).toContain(
      `stdin: {"email":"update-smoke@openmapx.org","password":"${password}"}`,
    );
    for (const call of [signUp, signIn])
      expect(call.filter((line) => line.startsWith("arg:")).join("\n")).not.toContain(password);
    const session = join(dir, "session-cookie");
    expect(readFileSync(session, "utf8")).toBe(`better-auth.session_token=${cookie}\n`);
    expect(statSync(session).mode & 0o777).toBe(0o600);
  });

  it("polls the application job and names its error when it failed", () => {
    const { run, calls } = stubCurl();
    const result = run(`wait_for_job j1 5`, {
      body: '{"id":"j1","type":"backup.schedule.run","status":"failed","error":"boom\\nagain"}',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("job j1 (backup.schedule.run): failed (error: boom again)");
    expect(calls()[0]).toContain("arg: https://localhost/api/admin/jobs/j1?source=application");
  });

  it("prints state and last 50 job logs from a large body via stdin without SSE fetch", () => {
    const { run, calls } = stubCurl();
    const logs = Array.from({ length: 120 }, (_, i) => ({
      seq: i + 1,
      stream: i % 2 === 0 ? "stdout" : "stderr",
      line: `log-entry-${i + 1} ${"x".repeat(1500)}`,
    }));
    const largeBody = JSON.stringify({
      id: "j-large",
      type: "backup.schedule.run",
      status: "failed",
      progress: 40,
      error: "Install failed at step start",
      result: {
        failedStep: "start",
        rollback: { outcome: "completed" },
        observation: { state: "unknown", reason: "transport", nextCheckAt: null },
      },
      logs,
    });
    expect(Buffer.byteLength(largeBody)).toBeGreaterThan(150 * 1024);
    const result = run(`wait_for_job j-large 5`, { body: largeBody });
    expect(result.status).not.toBe(0);
    expect(calls()).toHaveLength(1);
    expect(result.stderr).toContain('"failedStep": "start"');
    expect(result.stderr).toContain("log-entry-120");
    expect(result.stderr).toContain("log-entry-71");
    expect(result.stderr).not.toContain("log-entry-70 ");
  });

  it("filters extension containers by label without extension_id and bounds control status with timeout 30", () => {
    expect(script).toContain('--filter "label=org.openmapx.extension"');
    expect(script).not.toContain('--filter "label=org.openmapx.extension=$extension_id"');
    expect(script).toMatch(/timeout 30 pnpm --silent openmapx control status/);
    const jobDiagSection = script.slice(
      script.indexOf("print_job_diagnostics() {"),
      script.indexOf("extension_confirmation() {"),
    );
    expect(jobDiagSection).not.toContain("/events?source=application");
    expect(jobDiagSection).not.toContain('BODY="$body"');
    expect(jobDiagSection).not.toContain('EVENTS="$events"');
  });

  it.each([
    [
      "an error status",
      { http: "404", body: '{"message":"secret-body-text"}' },
      "job j1 (unknown): unanswered (last poll: HTTP 404, no job status in the answer)",
    ],
    [
      "an answer that is not a job",
      { http: "200", body: "<html>secret-body-text</html>" },
      "job j1 (unknown): unanswered (last poll: HTTP 200, no job status in the answer)",
    ],
    [
      "no answer",
      { http: "000", body: "" },
      "job j1 (unknown): unanswered (last poll: no HTTP answer (curl exit 7))",
    ],
    [
      "a job still running",
      { http: "200", body: '{"id":"j1","type":"backup.schedule.run","status":"running"}' },
      "job j1 (backup.schedule.run): running (last poll: HTTP 200, job status running)",
    ],
  ])("names what the last poll got at the timeout: %s", (_name, answer, message) => {
    const { run } = stubCurl();
    const result = run(`wait_for_job j1 1`, answer);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(message);
    expect(result.stdout + result.stderr).not.toContain("secret-body-text");
  });
});

describe("install smoke script behaviour", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tree(): string {
    const dir = mkdtempSync(join(tmpdir(), "install-smoke-test-"));
    scratch.push(dir);
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    mkdirSync(join(dir, "infra/docker"), { recursive: true });
    copyFileSync(
      resolve(root, "scripts/ci/install-smoke.sh"),
      join(dir, "scripts/ci/install-smoke.sh"),
    );
    copyFileSync(
      resolve(root, "infra/docker/.env.example"),
      join(dir, "infra/docker/.env.example"),
    );
    return dir;
  }

  /** Stubs for the tools the script needs; docker records every call and answers as configured. */
  function stubs(
    dir: string,
    answers: { containers?: string; volumes?: string; failList?: string },
  ): string {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "docker-calls.log");
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh
echo "$*" >> "${log}"
[ "$1" != "${answers.failList ?? ""}" ] || exit 2
case "$1 $2" in
  "ps --all") printf '%s' "${answers.containers ?? ""}" ;;
  "volume ls") printf '%s' "${answers.volumes ?? ""}" ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    for (const tool of ["node", "openssl", "pnpm", "curl", "awk"])
      writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return bin;
  }

  function runScript(dir: string, bin: string) {
    // Stop before any trap is armed if the preconditions unexpectedly pass.
    return spawnSync(
      "bash",
      ["-c", "source scripts/ci/install-smoke.sh; mktemp() { exit 9; }; main"],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INSTALL_SMOKE_SKIP_BUILD: "1" },
      },
    );
  }

  const dockerCalls = (dir: string) =>
    existsSync(join(dir, "docker-calls.log"))
      ? readFileSync(join(dir, "docker-calls.log"), "utf8").trim().split("\n")
      : [];

  it.each([
    ["update-smoke", "update_main"],
    ["restore-rehearsal", "rehearsal_main"],
  ])("refuses retained volumes before arming %s cleanup", (driver, entry) => {
    const dir = tree();
    const bin = stubs(dir, { volumes: "retained" });
    for (const name of ["update-smoke", "restore-rehearsal"]) {
      const file = `scripts/ci/${name}.sh`;
      copyFileSync(join(root, file), join(dir, file));
    }
    const result = spawnSync(
      "bash",
      [
        "-c",
        `
      source "scripts/ci/$1.sh"
      sudo() { :; }
      age() { :; }
      age-keygen() { :; }
      mktemp() { exit 9; }
      rehearsal_extension=demo
      extension_role=demo
      extension_schema=demo
      "$2"
    `,
        "bash",
        driver,
        entry,
      ],
      { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    );
    expect(result.stderr).toContain("already has volumes");
    expect(result.status).toBe(1);
    expect(dockerCalls(dir).some((call) => call.startsWith("rm "))).toBe(false);
  });

  it.each(["backup", "error"])("refuses unsafe ignored inventory (%s) before cleanup", (kind) => {
    const dir = tree();
    const bin = stubs(dir, {});
    if (kind === "backup") {
      expect(spawnSync("git", ["init", "-q"], { cwd: dir }).status).toBe(0);
      copyFileSync(join(root, ".gitignore"), join(dir, ".gitignore"));
      mkdirSync(join(dir, "infra/docker/backups"));
      writeFileSync(join(dir, "infra/docker/backups/archive"), "keep");
    }
    const result = runScript(dir, bin);
    expect(result.stderr).toContain(
      kind === "backup" ? "contains ignored files" : "cannot list ignored files",
    );
    expect(result.status).toBe(1);
    expect(dockerCalls(dir).some((call) => call.startsWith("rm "))).toBe(false);
  });

  it("refuses beside an existing .env and removes nothing", () => {
    const dir = tree();
    const bin = stubs(dir, {});
    writeFileSync(join(dir, "infra/docker/.env"), "POSTGRES_PASSWORD=keep-me\n");
    mkdirSync(join(dir, "infra/docker/data"));
    writeFileSync(join(dir, "infra/docker/data/file"), "data");

    const result = runScript(dir, bin);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("already exists; this check only runs on a fresh checkout");
    expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toBe(
      "POSTGRES_PASSWORD=keep-me\n",
    );
    expect(existsSync(join(dir, "infra/docker/data/file"))).toBe(true);
    expect(dockerCalls(dir).filter((call) => /^(rm|network rm|volume rm)\b/.test(call))).toEqual(
      [],
    );
  });

  it.each([
    ["failed container listing", { failList: "ps" }, "cannot list containers"],
    ["failed volume listing", { failList: "volume" }, "cannot list volumes"],
    ["containers", { containers: "abc123" }, "already has containers"],
    ["volumes", { volumes: "openmapx_openmapx-pgdata" }, "already has volumes"],
  ])("refuses when the project already has %s and removes nothing", (_name, answers, message) => {
    const dir = tree();
    const bin = stubs(dir, answers);
    mkdirSync(join(dir, "infra/docker/state"));
    writeFileSync(join(dir, "infra/docker/state/record"), "state");

    const result = runScript(dir, bin);

    expect(result.stderr).toContain(message);
    expect(result.status).toBe(1);
    expect(existsSync(join(dir, "infra/docker/state/record"))).toBe(true);
    expect(dockerCalls(dir).filter((call) => /^(rm|network rm|volume rm)\b/.test(call))).toEqual(
      [],
    );
    expect(result.stderr).not.toContain("container states");
  });

  /** Runs set_env_secret from the sourced script against a copy of the env template. */
  function writeSecret(githubActions: boolean) {
    const dir = tree();
    const envFile = join(dir, "infra/docker/.env");
    copyFileSync(join(dir, "infra/docker/.env.example"), envFile);
    const result = spawnSync(
      "bash",
      [
        "-c",
        'source "$1"; env_file="$2"; set_env_secret POSTGRES_PASSWORD',
        "bash",
        join(dir, "scripts/ci/install-smoke.sh"),
        envFile,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_ACTIONS: githubActions ? "1" : "",
        },
      },
    );
    return {
      result,
      env: readFileSync(envFile, "utf8"),
      template: readFileSync(join(dir, "infra/docker/.env.example"), "utf8"),
    };
  }

  /**
   * Runs assert_unprivileged_stack from the sourced script, whose
   * checkout is the temporary tree, against a docker that lists `containers`
   * and answers each inspect with the mounts `mounts` gives for that tree.
   */
  function serviceMountCheck(
    containers: string,
    mounts: (root: string) => string[],
    inspectExit = 0,
  ) {
    const dir = tree();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(dir, "mounts"),
      mounts(dir)
        .map((mount) => `${mount}\n`)
        .join(""),
    );
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh
case "$1" in
  ps) printf '%s' "${containers}" ;;
  inspect) cat "${join(dir, "mounts")}"; exit ${inspectExit} ;;
esac
`,
      { mode: 0o755 },
    );
    return spawnSync(
      "bash",
      [
        "-c",
        'source "$1"; assert_unprivileged_stack',
        "bash",
        join(dir, "scripts/ci/install-smoke.sh"),
      ],
      { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
    );
  }

  it("passes when a service mounts only directories below the checkout", () => {
    const result = serviceMountCheck("service1\n", (root) => [
      `${root}/infra/docker\t${root}/infra/docker`,
      `${root}/infra/docker/state\t${root}/infra/docker/state`,
    ]);
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ["source", (root: string) => `${root}\t/srv/elsewhere`],
    ["destination", (root: string) => `/srv/elsewhere\t${root}`],
    ["socket", () => "/var/run/docker.sock\t/run/socket"],
    ["credentials", () => "/home/user/.docker\t/credentials"],
    ["resolved source", (root: string) => `${realpathSync(root)}\t/srv/elsewhere`],
  ])("fails for a forbidden service mount (%s)", (_name, mount) => {
    const result = serviceMountCheck("service1\n", (root) => [mount(root)]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a service mounts host control files");
  });

  it("fails when docker inspect fails, rather than reading no mounts", () => {
    const result = serviceMountCheck("service1\n", () => [], 1);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot inspect service");
  });

  it("fails when the project has no containers", () => {
    const result = serviceMountCheck("", () => []);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no project containers");
  });

  /** Runs assert_no_legacy_warnings from the sourced script on `name`.log holding `output`. */
  function legacyWarningCheck(name: string, output: string | null) {
    const dir = tree();
    const work = join(dir, "work");
    mkdirSync(work);
    if (output !== null) writeFileSync(join(work, `${name}.log`), output);
    return spawnSync(
      "bash",
      [
        "-c",
        'source "$1"; work="$2"; assert_no_legacy_warnings "$3"',
        "bash",
        join(dir, "scripts/ci/install-smoke.sh"),
        work,
        name,
      ],
      { cwd: dir, encoding: "utf8" },
    );
  }

  it("passes a render that prints no message about an older installation", () => {
    const result = legacyWarningCheck(
      "render",
      "Rendered 9 services into infra/docker/state/host/configurations/cfg1_x\n",
    );
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    [
      "render",
      "The operations agent keeps the whole checkout mounted. It moves to its narrow mounts in a render on the host once nothing it needs is missing.",
    ],
    [
      "render",
      "The routes could not be written to services/traefik/config/dynamic, where a Traefik started by an Earlier Release still reads them: EACCES.",
    ],
    [
      "render",
      "The Transitous API keys have not been copied out of the checkout (infra/docker/secrets/transitous-api-keys/api-keys.json is missing): render again.",
    ],
    [
      "render",
      "services/martin/config/martin.yaml can't be read for the one-time import of your service file edits: it is a symbolic link. Render now uses the release's files, so an edit there would be lost: replace it with a regular file of yours holding your version, or delete it if the release's version will do (git restore services/martin/config/martin.yaml), and render again.",
    ],
    [
      "render",
      "Docker could not say whether a container still mounts services/traefik/config/dynamic; the routes were written there too.",
    ],
    [
      "check",
      "Traefik still reads its routes from services/traefik/config/dynamic, where render keeps writing them until no container mounts that directory.",
    ],
  ])("fails and shows the line when the %s output holds one", (name, message) => {
    const result = legacyWarningCheck(name, `Rendered\n⚠ ${message}\nDone\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("Done");
    expect(result.stderr).toContain(
      `${name} printed a message about converting an older installation`,
    );
  });

  it("fails when the output it should read is missing", () => {
    const result = legacyWarningCheck("check", null);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("check.log is missing");
  });

  it("writes a clean 64-hex secret and masks it on stdout under GitHub Actions", () => {
    const { result, env, template } = writeSecret(true);

    expect(result.status, result.stderr).toBe(0);
    const value = env.match(/^POSTGRES_PASSWORD=(.*)$/m)?.[1];
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(env).not.toContain("add-mask");
    expect(env.split("\n").length).toBe(template.split("\n").length);
    expect(result.stdout.trim()).toBe(`::add-mask::${value}`);
  });

  it("prints no mask command outside GitHub Actions", () => {
    const { result, env } = writeSecret(false);

    expect(result.status, result.stderr).toBe(0);
    expect(env.match(/^POSTGRES_PASSWORD=(.*)$/m)?.[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(result.stdout).toBe("");
  });
});

/** The body of a shell function of the install smoke script, up to its closing brace. */
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`\n${name}() {\n`);
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf("\n}\n", start) + 3);
}

describe("operations case", () => {
  const workflowText = readFileSync(resolve(root, ".github/workflows/install-smoke.yml"), "utf8");
  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "smoke-operations-test-"));
    scratch.push(dir);
    return dir;
  };

  it("runs case_operations only behind its switch, after the install, with its own Docker configuration", () => {
    const main = functionBody(script, "main");
    expect(main).toMatch(/INSTALL_SMOKE_OPERATIONS:-}" == "1" ]]; then\s+case_operations/);
    expect(main.indexOf("case_install")).toBeLessThan(main.indexOf("case_operations"));
    expect(main.indexOf("export DOCKER_CONFIG=")).toBeGreaterThan(-1);
    expect(main.indexOf("export DOCKER_CONFIG=")).toBeLessThan(main.indexOf("case_install"));
    expect(workflowText).toMatch(
      /INSTALL_SMOKE_OPERATIONS: \$\{\{ \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\) && '1' \|\| '' \}\}/,
    );
  });

  it("sets the switch only on nightly and manual runs", () => {
    const runStep = Object.values(workflow.jobs)
      .flatMap((job) => job.steps as (Step & { env?: Record<string, string> })[])
      .find((step) => step.run === "bash scripts/ci/install-smoke.sh");
    const expression = runStep?.env?.INSTALL_SMOKE_OPERATIONS ?? "";
    const evaluate = (event_name: string) =>
      expression.replace(/\$\{\{(.*?)\}\}/g, (_, value) =>
        String(runInNewContext(value, { github: { event_name } })),
      );
    expect(evaluate("schedule")).toBe("1");
    expect(evaluate("workflow_dispatch")).toBe("1");
    expect(evaluate("push")).toBe("");
    expect(evaluate("pull_request")).toBe("");
    expect(workflowText.split("INSTALL_SMOKE_OPERATIONS")).toHaveLength(2);
  });

  it("gives the host an empty Docker configuration of its own before the install, and runs the case after the extension cases", () => {
    const stubs = `case_install() { echo install; printf 'override:%s\\n' "\${DOCKER_CONFIG:-}";
         [[ -z "$operations_docker_config" ]] || cat "$operations_docker_config/config.json"; };
       case_store_extension() { echo store; }; case_extension_lifecycle() { echo lifecycle; };
       case_operations() { echo operations; }; case_retry_after_failed_start() { echo retry; };
       build_images() { :; }; pull_third_party_images() { :; };
       docker() { :; }; trap() { :; }; ignored_project_files() { :; }; env_file=/nonexistent/.env; main; rm -rf "$work"`;
    const off = sourced(stubs, {
      INSTALL_SMOKE_OPERATIONS: "",
      INSTALL_SMOKE_STORE_EXTENSION: "",
      INSTALL_SMOKE_LIFECYCLE_EXTENSION: "",
    });
    expect(off.stdout).toContain("Install smoke check passed");
    expect(off.stdout).not.toContain("operations");
    expect(off.stdout).not.toContain("OPENMAPX_DOCKER_CONFIG_DIR");

    const on = sourced(stubs, {
      INSTALL_SMOKE_OPERATIONS: "1",
      INSTALL_SMOKE_STORE_EXTENSION: "demo",
      INSTALL_SMOKE_LIFECYCLE_EXTENSION: "other",
    });
    expect(on.status, on.stderr).toBe(0);
    expect(on.stdout.match(/^(install|store|lifecycle|operations|retry)$/gm)).toEqual([
      "install",
      "store",
      "lifecycle",
      "operations",
      "retry",
    ]);
    expect(on.stdout).toMatch(/^override:\/.+\/docker-config$/m);
    expect(on.stdout).toMatch(/^\{\}$/m);
  });

  it("writes the overrides into the environment file after the template's values", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "infra/docker/secrets"), { recursive: true });
    copyFileSync(
      resolve(root, "infra/docker/.env.example"),
      join(dir, "infra/docker/.env.example"),
    );
    const result = sourced(
      `root=${JSON.stringify(dir)}; cd "$root"; pnpm() { :; };
       environment_overrides=("OPENMAPX_RELEASE=main")
       configure_environment`,
      { INSTALL_SMOKE_STORE_EXTENSION: "" },
    );
    expect(result.status, result.stderr).toBe(0);
    const env = readFileSync(join(dir, "infra/docker/.env"), "utf8");
    expect(env.match(/^OPENMAPX_RELEASE=.*$/gm)).toEqual(["OPENMAPX_RELEASE=main"]);
  });

  it("runs every step, and the anonymous pull only with a store extension", () => {
    const body = (ext: string) =>
      sourced(
        `cookie_file=/dev/null; operations_log_driver() { echo log-driver; }; operations_storage() { echo statistics; };
         operations_stopped_service() { echo stopped-service; }; operations_report() { echo report; };
         operations_anonymous_pull() { echo "anonymous-pull $1"; }; create_admin_session() { echo session; };
         case_operations`,
        { INSTALL_SMOKE_STORE_EXTENSION: ext },
      );
    const steps = (output: string) =>
      output.match(/^(session|log-driver|statistics|stopped-service|report|anonymous-pull.*)$/gm);
    const without = body("");
    expect(without.status, without.stderr).toBe(0);
    expect(steps(without.stdout)).toEqual([
      "session",
      "log-driver",
      "statistics",
      "stopped-service",
      "report",
    ]);
    const withExtension = body("openconditions");
    expect(steps(withExtension.stdout)).toEqual([
      "session",
      "log-driver",
      "statistics",
      "stopped-service",
      "report",
      "anonymous-pull openconditions",
    ]);
  });

  it("keeps the stopped-service item and its notifications across an API restart", () => {
    const run = (raisedAfter: string, rowsAfter: string) => {
      const dir = tempDir();
      const log = join(dir, "calls.log");
      const result = sourced(
        `record() { printf '%s\\n' "$*" >> ${JSON.stringify(log)}; }
         openmapx() { record "openmapx $*"; }; admin_api() { record "api $*"; echo '{"ok":true,"groups":[{"settings":[{"key":"operations.notifyWebhookUrl","source":"database"}]}]}'; }
         docker() { record "docker $*"; }
         wait_for_attention() { record "wait $*"; }
         wait_services_healthy() { record "healthy $*"; }
         sleep() { record "sleep $*"; restarted=1; }
         restarted=0
         attention_field() { if ((restarted)); then echo ${JSON.stringify(raisedAfter)}; else echo '"2026-12-11T00:00:00.000Z"'; fi; }
         notification_rows() { if ((restarted)); then echo ${rowsAfter}; else echo 2; fi; }
         operations_stopped_service`,
      );
      return { result, calls: existsSync(log) ? readFileSync(log, "utf8") : "" };
    };
    const kept = run('"2026-12-11T00:00:00.000Z"', "2");
    expect(kept.result.status, kept.result.stderr).toBe(0);
    expect(kept.calls.trim().split("\n")).toEqual([
      'api PATCH /api/admin/settings {"operations.notifyWebhookUrl":"http://127.0.0.1:9/hook"}',
      "docker stop openmapx-web",
      "openmapx services recover-due",
      "wait present service-stopped:web 180",
      "docker restart openmapx-api",
      "healthy api",
      "sleep 150",
      "docker start openmapx-web",
      "openmapx services recover-due",
      "wait absent service-stopped:web 180",
      'api PATCH /api/admin/settings {"operations.notifyWebhookUrl":""}',
    ]);
    const reraised = run('"2026-12-11T00:03:00.000Z"', "2");
    expect(reraised.result.status).not.toBe(0);
    expect(reraised.result.stderr).toContain("was not kept");
    const notifiedAgain = run('"2026-12-11T00:00:00.000Z"', "4");
    expect(notifiedAgain.result.status).not.toBe(0);
    expect(notifiedAgain.result.stderr).toContain("queued another notification");
  });

  it("requires every project container to log with the local driver", () => {
    const run = (drivers: string) =>
      sourced(
        `project_containers() { printf 'a\\nb\\n'; }
         docker() { case "$1" in inspect) case "$4" in a) echo "/openmapx-api local" ;; b) echo "/openmapx-web ${drivers}" ;; esac ;; logs) echo line ;; esac; }
         operations_log_driver`,
      );
    expect(run("local").status, run("local").stderr).toBe(0);
    const failed = run("json-file");
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("/openmapx-web logs with json-file");
  });

  it("finds each filesystem by its id or among the ids sharing it", () => {
    const status = (filesystems: unknown[]) =>
      JSON.stringify({ measuredAt: "2026-12-11T00:00:00.000Z", filesystems });
    const entry = (id: string, sharedWith: string[], totalBytes = 100) => ({
      id,
      totalBytes,
      freeBytes: 50,
      totalInodes: 10,
      freeInodes: 5,
      sharedWith,
      level: "ok",
    });
    const check = (body: string) => sourced(`storage_has_figures "$BODY"`, { BODY: body });
    const oneDisk = check(status([entry("data", ["backups", "state", "docker"])]));
    expect(oneDisk.status, oneDisk.stderr).toBe(0);
    const missing = check(status([entry("data", ["backups", "state"])]));
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("docker");
    const empty = check(status([entry("data", ["backups", "state", "docker"], 0)]));
    expect(empty.status).not.toBe(0);
  });

  it("counts every planted value in the report and fails on any hit", () => {
    const dir = tempDir();
    const report = join(dir, "report.json");
    writeFileSync(
      report,
      '{"logs":{"services":{"web":["connect [credential] at [coordinates]"]}}}\n',
    );
    const clean = sourced(
      `assert_report_clean "$REPORT" update-smoke@openmapx.org PlantedPw1 48.137154 "Smoke Planted Person"`,
      { REPORT: report },
    );
    expect(clean.status, clean.stderr).toBe(0);
    writeFileSync(
      report,
      '{"logs":{"services":{"web":["connect postgres://smoke:PlantedPw1@db/x"]}}}\n',
    );
    const leaked = sourced(`assert_report_clean "$REPORT" 48.137154 PlantedPw1`, {
      REPORT: report,
    });
    expect(leaked.status).not.toBe(0);
    expect(leaked.stderr).toContain("PlantedPw1");
    expect(leaked.stderr).not.toContain("48.137154");
  });

  it("matches the runner's addresses as whole addresses only", () => {
    const dir = tempDir();
    const report = join(dir, "report.json");
    writeFileSync(report, '{"host":{"dockerVersion":"10.1.0.45"}}\n');
    const partial = sourced(`assert_report_without_addresses "$REPORT" 10.1.0.4`, {
      REPORT: report,
    });
    expect(partial.status, partial.stderr).toBe(0);
    const whole = sourced(`assert_report_without_addresses "$REPORT" 10.1.0.45 fe80::1`, {
      REPORT: report,
    });
    expect(whole.status).not.toBe(0);
    expect(whole.stderr).toContain("10.1.0.45");
  });

  it("requires the filtered logs of the stopped services in the report", () => {
    const dir = tempDir();
    const report = join(dir, "report.json");
    const write = (services: Record<string, string[]>) =>
      writeFileSync(
        report,
        JSON.stringify({ format: "openmapx-diagnostics", logs: { services, api: [] } }),
      );
    write({ "data-manager": ["started"], web: ["Ready"] });
    const kept = sourced(`report_has_service_logs "$REPORT" data-manager web`, { REPORT: report });
    expect(kept.status, kept.stderr).toBe(0);
    write({ "data-manager": ["started"], web: [] });
    const dropped = sourced(`report_has_service_logs "$REPORT" data-manager web`, {
      REPORT: report,
    });
    expect(dropped.status).not.toBe(0);
    expect(dropped.stderr).toContain("web");
  });

  it("plants the bad credential for ghcr.io and every registry of the extension's images", () => {
    const dir = tempDir();
    const result = sourced(
      `operations_docker_config=${JSON.stringify(dir)}
       plant_registry_credential "$(printf 'ghcr.io/example/one:1@sha256:%064d\\nquay.io/example/two:2\\nexample/three\\n' 0)"
       stat -c %a "$operations_docker_config/config.json" 2>/dev/null || stat -f %Lp "$operations_docker_config/config.json"`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("600");
    const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as {
      auths: Record<string, { auth: string }>;
    };
    expect(Object.keys(config.auths).sort()).toEqual([
      "ghcr.io",
      "https://index.docker.io/v1/",
      "quay.io",
    ]);
    for (const value of Object.values(config.auths))
      expect(Buffer.from(value.auth, "base64").toString()).toMatch(/^[^:]+:.+$/);
  });

  it("accepts pulls of the extension's images only, and requires each of them", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const images = `ghcr.io/example/feed:1.2@${digest}\nexample/worker:3`;
    const check = (pulled: string) =>
      sourced(`assert_only_pulled "$IMAGES" "$PULLED"`, { IMAGES: images, PULLED: pulled });
    const both = check(`ghcr.io/example/feed@${digest}\nexample/worker:3`);
    expect(both.status, both.stderr).toBe(0);
    const builtIn = check(
      `ghcr.io/example/feed@${digest}\nexample/worker:3\nghcr.io/openmapx/api:main`,
    );
    expect(builtIn.status).not.toBe(0);
    expect(builtIn.stderr).toContain("ghcr.io/openmapx/api:main");
    const missing = check(`example/worker:3`);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("ghcr.io/example/feed");
    expect(check("").status).not.toBe(0);
  });

  /** Step 5 against stubs: `services` are the extension's enabled services, `shared` the image ids another container uses. */
  function anonymousPull(options: { services: string; shared?: string }) {
    const dir = tempDir();
    const log = join(dir, "calls.log");
    const result = sourced(
      `operations_docker_config=${JSON.stringify(dir)}
       printf '{}\\n' > "$operations_docker_config/config.json"
       store_extension_setting_args=(--set-file "instanceId=/tmp/setting-1")
       record() { printf '%s\\n' "$*" >> ${JSON.stringify(log)}; }
       install_case_extension() { record "install $*"; extension_id=openconditions; extension_services=(${options.services}); step "Install the extension"; }
       service_containers() { echo "c-$1"; }
       openmapx() { record "command $*"; }
       docker() {
         case "$1" in
           inspect) case "$4" in c-feed) echo "ghcr.io/example/feed:1 sha256:abc" ;; *) echo "ghcr.io/openmapx/api:main sha256:core" ;; esac ;;
           ps) [[ "$5" != "ancestor=${options.shared ?? "none"}" ]] || echo used ;;
           image) [[ "$2" == inspect ]] || record "docker $*" ;;
           events) record "$*"; echo "ghcr.io/example/feed:1" ;;
         esac
       }
       plant_registry_credential() { record "plant"; printf '{"auths":{}}' > "$operations_docker_config/config.json"; }
       operations_anonymous_pull openconditions`,
    );
    return {
      result,
      calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
      config: readFileSync(join(dir, "config.json"), "utf8").trim(),
    };
  }

  it("skips the anonymous pull for an extension without an image of its own", () => {
    for (const run of [
      anonymousPull({ services: "" }),
      anonymousPull({ services: "shared", shared: "sha256:core" }),
    ]) {
      expect(run.result.status, run.result.stderr).toBe(0);
      expect(run.result.stdout).toContain("Skipping the anonymous pull");
      expect(run.calls).not.toContain("plant");
      expect(run.calls.some((call) => call.startsWith("docker image rm"))).toBe(false);
      expect(run.config).toBe("{}");
    }
    const shared = anonymousPull({ services: "shared", shared: "sha256:core" });
    expect(shared.result.stdout).toContain("Keeping ghcr.io/openmapx/api:main");
  });

  it("names the measured install and the comparison as their own steps", () => {
    const run = anonymousPull({ services: "feed" });
    expect(run.result.stdout).toMatch(
      /==> Install the extension\n==> Read the images of the extension's services\n/,
    );
    expect(run.result.stdout).toMatch(
      /==> Install the extension\n==> Compare the pulls with the extension's images\n/,
    );
  });

  it("learns the images, removes them, plants the credential, reinstalls and restores the empty configuration", () => {
    const { result, calls, config } = anonymousPull({ services: "feed" });
    expect(result.status, result.stderr).toBe(0);
    expect(calls[0]).toBe(
      "install --allow-stateless openconditions --set-file instanceId=/tmp/setting-1",
    );
    expect(calls.splice(1, 1)).toEqual(["command ext remove openconditions"]);
    expect(calls[1]).toBe("command ext purge openconditions --yes");
    expect(calls[2]).toBe("docker image rm --force sha256:abc");
    expect(calls[3]).toBe("plant");
    expect(calls[4]).toBe(calls[0]);
    expect(calls[5]).toMatch(
      /^events --since \d+ --until \d+ --filter type=image --filter event=pull --format \{\{\.Actor\.ID\}\}$/,
    );
    expect(calls.slice(6)).toEqual([
      "command ext remove openconditions",
      "command ext purge openconditions --yes",
    ]);
    expect(config).toBe("{}");
  });

  it("waits until the API reports the stopped services as not running", () => {
    const dir = tempDir();
    const counter = join(dir, "polls");
    writeFileSync(counter, "0");
    const run = sourced(
      `admin_api() {
         local n; n=$(( $(cat ${JSON.stringify(counter)}) + 1 )); echo "$n" > ${JSON.stringify(counter)}
         if ((n < 3)); then echo '{"services":[{"id":"web","status":"running"},{"id":"data-manager","status":"exited"}]}';
         else echo '{"services":[{"id":"web","status":"not-running"},{"id":"data-manager","status":"exited"}]}'; fi
       }
       sleep() { :; }
       wait_services_stopped_in_api 60 data-manager web && echo stopped`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("stopped");
    expect(readFileSync(counter, "utf8").trim()).toBe("3");

    const never = sourced(
      `admin_api() { echo '{"services":[{"id":"web","status":"running"}]}'; }
       sleep() { SECONDS=$((SECONDS + 30)); }
       wait_services_stopped_in_api 60 web`,
    );
    expect(never.status).not.toBe(0);
    expect(never.stderr).toContain("still running for the API: web");
    expect(never.stderr).toContain("did not report web as stopped within 60s");
  });

  it("requires the planted text in the container's log before the report is checked", () => {
    const run = (log: string) =>
      sourced(
        `docker() { printf '%s\\n' "$LOG"; }; assert_log_contains openmapx-web zzsmokeplanted`,
        {
          LOG: log,
        },
      );
    expect(run("GET /api/search?q=zzsmokeplanted 200").status).toBe(0);
    const missing = run("ready");
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("did not reach the log of openmapx-web");
  });

  it("polls storage until the agent answers", () => {
    const dir = tempDir();
    const counter = join(dir, "polls");
    writeFileSync(counter, "0");
    const storage = JSON.stringify({
      measuredAt: "2026-12-11T00:00:00.000Z",
      filesystems: [
        {
          id: "data",
          totalBytes: 100,
          freeBytes: 50,
          totalInodes: null,
          freeInodes: null,
          sharedWith: ["backups", "state", "docker"],
          level: "ok",
        },
      ],
    });
    const run = sourced(
      `admin_api() {
         case "$2" in
           */storage)
             local n; n=$(( $(cat ${JSON.stringify(counter)}) + 1 )); echo "$n" > ${JSON.stringify(counter)}
             if ((n < 2)); then echo '{"unavailable":"agent"}'; return 22; fi
             printf '%s\\n' "$STORAGE" ;;
         esac
       }
       sleep() { :; }
       openmapx() { [[ "$*" == "services recover-due" ]]; }; operations_storage`,
      { STORAGE: storage },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(counter, "utf8").trim()).toBe("2");
  });
});
