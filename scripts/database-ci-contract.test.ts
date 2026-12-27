import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createImpactPlan, mergeQueueDatabaseGroups, verifyResults } from "./ci-impact-plan.mjs";
import {
  databaseMatrix,
  nightlyDatabaseGroups,
  nightlyDatabaseShards,
  shardDatabaseCommand,
} from "./database-test-shards.mjs";
import { createDatabaseTestCommand, withWorkerDatabases } from "./test-database.mjs";

const root = resolve(import.meta.dirname, "..");

function read(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), "utf8");
}

const groupNames = ["api-privacy", "ingestion", "export-restore", "crash-points"];
const groupsFile = resolve(root, "scripts/database-test-groups.json");
const groups: Record<string, string[]> = JSON.parse(readFileSync(groupsFile, "utf8"));
const timings: Record<string, number> = JSON.parse(
  readFileSync(resolve(root, "scripts/database-test-timings.json"), "utf8"),
);
const nightlyWorkflow = ".github/workflows/crash-points-nightly.yml";
/** The nightly workflow's matrix expression for the shard it runs. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not a template.
const matrixPart = "${{ matrix.part }}";
/** The groups `pnpm test:database` runs without a group, as `all`. */
function allUnion(): string[] {
  return Object.entries(groups)
    .filter(([group]) => group !== "crash-points-nightly")
    .flatMap(([, files]) => files);
}
function nightlyScenarioFiles(): string[] {
  return groups["crash-points-nightly"] ?? [];
}

function command(
  group: string,
  env: NodeJS.ProcessEnv = {
    DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/openmapx_test",
  },
) {
  return createDatabaseTestCommand(group, env) as {
    args: string[];
    env: NodeJS.ProcessEnv;
  };
}

describe("required database test gate", () => {
  it("gives all groups independent migrated PostGIS services and aggregates every result", () => {
    const workflow = read(".github/workflows/ci.yml");
    const databaseJob =
      workflow.match(/^ {2}database:\n[\s\S]*?(?=^ {2}\w[\w-]*:|$(?![\s\S]))/m)?.[0] ?? "";
    const matrixGroups = [...new Set(databaseMatrix.map((entry) => entry.group))];
    expect(matrixGroups).toEqual(groupNames);
    expect(matrixGroups).toEqual(
      Object.keys(groups).filter((group) => group !== "crash-points-nightly"),
    );
    const parsed = parse(workflow);
    expect(parsed.jobs.database.strategy.matrix).toBe(
      "${{ fromJSON(needs.select.outputs['database-matrix']) }}",
    );
    expect(databaseJob).toContain("fail-fast: false");
    expect(databaseJob).toContain(
      "DATABASE_URL: postgresql://postgres:postgres@127.0.0.1:5432/openmapx_test",
    );
    expect(databaseJob).toContain(
      `contains(fromJSON('["api-privacy", "ingestion", "crash-points"]'), matrix.group) && 90 || 30`,
    );
    const production = JSON.parse(read("services/postgis/service.json")).container;
    expect(parsed.jobs.database.services.postgis.image).toBe(
      `${production.image}:${production.tag}@${production.digest}`,
    );
    expect(production.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(databaseJob).toContain(
      '--health-cmd "pg_isready -h 127.0.0.1 -U postgres -d openmapx_test"',
    );
    expect(databaseJob).toContain("pnpm --filter @openmapx/api exec drizzle-kit migrate");
    expect(databaseJob).toContain(
      'run: pnpm test:database "${TEST_DB_GROUP}" "${TEST_DB_PART}/${TEST_DB_TOTAL}"',
    );
    expect(databaseJob).not.toContain("continue-on-error:");
    // Retained backups are handled manually by the operator; no CI step
    // builds a per-subject backup extraction fixture.
    expect(workflow).not.toContain("OPENMAPX_REAL_BACKUP_FIXTURE");
    expect(workflow).toMatch(/needs:\s*\[[^\]]*\bdatabase\b[^\]]*\]/);
    expect(workflow).toContain("run: node scripts/ci-impact-plan.mjs verify");
    expect(workflow).toContain("node scripts/database-test-shards.mjs verify");
    const packageJson = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(packageJson.scripts["test:database"]).toBe("node scripts/test-database.mjs");
  });

  it("runs crash-points-nightly only from its scheduled workflow", () => {
    const matrixGroups = [...new Set(databaseMatrix.map((entry) => entry.group))];
    expect(Object.keys(groups)).toContain("crash-points-nightly");
    expect(matrixGroups).toEqual(
      Object.keys(groups).filter((group) => group !== "crash-points-nightly"),
    );
    expect(nightlyDatabaseGroups).toEqual(["crash-points-nightly"]);
    expect(mergeQueueDatabaseGroups).not.toContain("crash-points-nightly");
    const all = command("all").args.slice(5);
    expect(all.sort()).toEqual(allUnion().sort());
    for (const file of nightlyScenarioFiles()) expect(all, file).not.toContain(file);

    const workflow = read(nightlyWorkflow);
    expect(workflow).toContain(`run: pnpm test:database crash-points-nightly ${matrixPart}/2\n`);
    const parsed = parse(workflow);
    expect(Object.keys(parsed.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    // A manual run on the same ref queues behind the nightly one; nothing is cancelled.
    expect(Object.keys(parsed.concurrency).sort()).toEqual(["cancel-in-progress", "group"]);
    expect(parsed.concurrency["cancel-in-progress"]).toBe(false);
    expect(parsed.concurrency.group).toMatch(
      /^crash-points-nightly-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}$/,
    );
    for (const name of readdirSync(resolve(root, ".github/workflows"))) {
      if (`.github/workflows/${name}` === nightlyWorkflow) continue;
      expect(read(`.github/workflows/${name}`), name).not.toContain("crash-points-nightly");
    }
    // A shard its workflow does not run is refused.
    expect(() =>
      shardDatabaseCommand({
        group: "crash-points-nightly",
        shard: "1/1",
        command: command("crash-points-nightly"),
        collect: () => [],
        receiptPath: undefined,
      }),
    ).toThrow(/Unconfigured database shard/);
  });

  it("runs crash-points-nightly as its workflow's two shards, outside the required matrix", () => {
    expect(nightlyDatabaseShards).toEqual([
      { group: "crash-points-nightly", part: 1, total: 2 },
      { group: "crash-points-nightly", part: 2, total: 2 },
    ]);
    for (const { group } of nightlyDatabaseShards) {
      expect(nightlyDatabaseGroups).toContain(group);
      expect(databaseMatrix.map((entry) => entry.group)).not.toContain(group);
    }
    const parsed = parse(read(nightlyWorkflow));
    const [job] = Object.values(parsed.jobs) as {
      name: string;
      "timeout-minutes": number;
      strategy: { "fail-fast": boolean; matrix: { part: number[] } };
      steps: { run?: string; "timeout-minutes"?: number }[];
    }[];
    expect(job?.strategy["fail-fast"]).toBe(false);
    expect(job?.strategy.matrix).toEqual({
      part: nightlyDatabaseShards.map((shard) => shard.part),
    });
    expect(job?.name).toContain(`${matrixPart}/2`);
    // A hang fails the step before the job's limit, so its evidence is uploaded.
    const run = job?.steps.find((step) => step.run?.startsWith("pnpm test:database"));
    expect(run?.["timeout-minutes"]).toBeGreaterThan(0);
    expect(run?.["timeout-minutes"]).toBeLessThan(job?.["timeout-minutes"] ?? 0);

    // The two shards together run every nightly file exactly once, each a share.
    const files = nightlyScenarioFiles();
    const selected = nightlyDatabaseShards.map(({ group, part, total }) => {
      const shard = shardDatabaseCommand({
        group,
        shard: `${part}/${total}`,
        command: command(group),
        cwd: root,
        source: "local",
        receiptPath: undefined,
        collect: (args: string[]) =>
          args.filter((arg) => files.includes(arg)).map((file) => ({ file: resolve(root, file) })),
      });
      expect(shard.receipt.all.sort()).toEqual([...files].sort());
      expect(shard.receipt.selected.length).toBeGreaterThan(0);
      return shard.receipt.selected;
    });
    expect(selected.flat().sort()).toEqual([...files].sort());
    for (const file of files)
      expect(Object.keys(timings), `${file} has a timing weight`).toContain(file);
  });

  it("refuses a database matrix that lists a nightly group", () => {
    const temp = mkdtempSync(join(tmpdir(), "openmapx-db-nightly-matrix-"));
    try {
      mkdirSync(join(temp, "scripts"));
      for (const file of ["database-test-shards.mjs", "database-test-timings.json"])
        copyFileSync(resolve(root, "scripts", file), join(temp, "scripts", file));
      writeFileSync(
        join(temp, "scripts/database-test-shards.json"),
        JSON.stringify([...databaseMatrix, { group: "crash-points-nightly", part: 1, total: 1 }]),
      );
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", 'await import("./scripts/database-test-shards.mjs");'],
        { cwd: temp, encoding: "utf8", timeout: 5000 },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("crash-points-nightly runs only on its schedule");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("mirrors the required crash-point job's database and sandbox prerequisites", () => {
    const parsed = parse(read(nightlyWorkflow));
    const ci = parse(read(".github/workflows/ci.yml"));
    const [jobName, ...others] = Object.keys(parsed.jobs);
    expect(others).toEqual([]);
    const job = parsed.jobs[jobName as string];
    expect(job.services.postgis).toEqual(ci.jobs.database.services.postgis);
    expect(job.env.DATABASE_URL).toBe(ci.jobs.database.env.DATABASE_URL);
    type Step = { name?: string; uses?: string; run?: string; if?: string; with?: object };
    const steps: Step[] = job.steps;
    const ciSteps: Step[] = ci.jobs.database.steps;
    const uses = (list: Step[]) => list.flatMap((step) => (step.uses ? [step.uses] : []));
    for (const action of uses(steps)) expect(uses(ciSteps), action).toContain(action);
    const runOf = (list: Step[], text: string) => list.find((step) => step.run?.includes(text));
    expect(runOf(steps, "drizzle-kit migrate")?.run).toBe(
      runOf(ciSteps, "drizzle-kit migrate")?.run,
    );
    const prerequisites = runOf(ciSteps, "unshare --version")?.run?.split("\n") ?? [];
    expect(prerequisites).toEqual(expect.arrayContaining(["sudo -n true", "setpriv --version"]));
    expect(runOf(steps, "unshare --version")?.run?.split("\n")).toEqual(
      prerequisites.filter((line) => !line.startsWith("echo ")),
    );
    const evidence = steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    const ciEvidence = ciSteps.find(
      (step) =>
        step.uses?.startsWith("actions/upload-artifact@") && step.if?.includes("crash-points"),
    );
    // A shard cancelled at the job's limit still uploads what it kept.
    expect(evidence?.if).toBe("failure() || cancelled()");
    expect(evidence?.with).toMatchObject({
      name: `crash-point-nightly-logs-${matrixPart}`,
      path: (ciEvidence?.with as { path: string }).path,
      "if-no-files-found": "ignore",
    });
    const run = runOf(steps, "pnpm test:database") as Step & { env: Record<string, string> };
    // The suite's evidence filter writes only the kept files into this directory.
    expect(run.env.OPENMAPX_CRASH_LOG_DIR).toBe((evidence?.with as { path: string }).path);
  });

  it("sets the variable the scenarios are enabled by in the nightly workflow", () => {
    const parsed = parse(read(nightlyWorkflow));
    const [job] = Object.values(parsed.jobs) as { env: Record<string, unknown> }[];
    expect(job?.env).toMatchObject({
      OPENMAPX_RUN_DATABASE_TESTS: "1",
      OPENMAPX_RUN_CRASH_POINT_TESTS: "1",
    });
    for (const file of nightlyScenarioFiles())
      expect(read(file), file).toContain(
        'enabled: process.env.OPENMAPX_RUN_DATABASE_TESTS === "1"',
      );
  });

  it("lists the twelve nightly crash-point scenarios, each on disk", () => {
    const scenarios = "apps/api/src/services/__tests__/crash-points/scenarios";
    expect(nightlyScenarioFiles()).toEqual(
      [
        "helper-interface-missing",
        "helper-killed-during-migration-committed",
        "helper-killed-during-migration-rolled-back",
        "host-restart-during-replace",
        "migration-fails",
        "operator-killed-during-backup",
        "revert-image-removed",
        "rollback-fails",
        "soak-probe-failure",
        "unhealthy-api-after-migration-finish",
        "unhealthy-api-after-migration-revert",
      ].map((name) => `${scenarios}/${name}.test.ts`),
    );
    for (const file of nightlyScenarioFiles())
      expect(existsSync(resolve(root, file)), file).toBe(true);
    for (const file of nightlyScenarioFiles())
      expect(groups["crash-points"], file).not.toContain(file);
  });

  it("runs nothing for an unsharded nightly group without files and refuses every other empty run", () => {
    const temp = mkdtempSync(join(tmpdir(), "openmapx-db-empty-contract-"));
    try {
      mkdirSync(join(temp, "scripts"));
      const vitest = join(temp, "node_modules/vitest");
      mkdirSync(vitest, { recursive: true });
      copyFileSync(
        resolve(root, "scripts/test-database.mjs"),
        join(temp, "scripts/test-database.mjs"),
      );
      for (const file of [
        "database-test-shards.mjs",
        "database-test-shards.json",
        "database-test-timings.json",
      ])
        copyFileSync(resolve(root, "scripts", file), join(temp, "scripts", file));
      writeFileSync(
        join(temp, "scripts/database-test-groups.json"),
        JSON.stringify({ ingestion: [], "crash-points-nightly": [] }),
      );
      writeFileSync(
        join(vitest, "package.json"),
        JSON.stringify({ exports: { "./package.json": "./package.json" } }),
      );
      // Without file filters Vitest would run every suite; it must not start at all.
      writeFileSync(join(vitest, "vitest.mjs"), "process.exit(23);\n");
      const launch = (...args: string[]) =>
        spawnSync(process.execPath, [join(temp, "scripts/test-database.mjs"), ...args], {
          env: {
            ...process.env,
            DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/openmapx_test",
          },
          cwd: temp,
          encoding: "utf8",
          timeout: 5000,
        });
      const nightly = launch("crash-points-nightly");
      expect(nightly.status, nightly.stderr).toBe(0);
      expect(nightly.stdout).toContain("crash-points-nightly has no test files; nothing to run.");
      // Its workflow's configured shards of an empty group are refused too.
      for (const args of [
        ["crash-points-nightly", "1/1"],
        ...nightlyDatabaseShards.map(({ group, part, total }) => [group, `${part}/${total}`]),
        ["ingestion"],
        ["ingestion", "1/2"],
      ]) {
        const refused = launch(...args);
        expect(refused.status, args.join(" ")).toBe(1);
        expect(refused.stderr, args.join(" ")).toContain(`${args[0]} has no test files\n`);
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it.each<[string | undefined, boolean]>([
    ["success", false],
    ["failure", true],
    ["cancelled", true],
    ["skipped", true],
    [undefined, true],
  ])("fails the aggregate for database result %s", (result, shouldFail) => {
    const plan = createImpactPlan({ event: "push", head: "a".repeat(40), paths: [] });
    const needs: Record<string, { result?: string }> = Object.fromEntries(
      Object.keys(plan.jobs).map((id) => [id, { result: "success" }]),
    );
    needs.database = { result };
    needs["docker-build"] = { result: "skipped" };
    if (shouldFail) expect(() => verifyResults(plan, needs, "push")).toThrow();
    else expect(() => verifyResults(plan, needs, "push")).not.toThrow();
  });

  it("discovers gated suites and requires exactly one enabled group owner for each", () => {
    function discover(directory: string): string[] {
      return readdirSync(resolve(root, directory), { withFileTypes: true }).flatMap((entry) => {
        if (["node_modules", "dist", ".next", ".turbo"].includes(entry.name)) return [];
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) return discover(path);
        return entry.isFile() && /\.(test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
      });
    }
    const inventory: { suite: string; flag: string; source: string }[] = [];
    for (const suite of ["apps", "packages", "services", "integrations", "scripts"].flatMap(
      discover,
    )) {
      const source = read(suite);
      // Parsing every suite into an AST is the expensive part; only files that
      // name a candidate flag at all can contribute to the inventory.
      if (!/OPENMAPX_(?:RUN_|POSTGRES_TESTS)/.test(source)) continue;
      const file = ts.createSourceFile(suite, source, ts.ScriptTarget.Latest, true);
      const flags = new Set<string>();
      function visit(node: ts.Node): void {
        if (
          ts.isPropertyAccessExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "process" &&
          node.expression.name.text === "env" &&
          /OPENMAPX_(?:RUN_.*(?:DATABASE|DAWARICH).*TESTS|POSTGRES_TESTS)/.test(node.name.text)
        )
          flags.add(node.name.text);
        ts.forEachChild(node, visit);
      }
      visit(file);
      for (const flag of flags) inventory.push({ suite, flag, source });
    }
    expect(inventory.length).toBeGreaterThan(0);
    for (const { suite, flag, source } of inventory) {
      expect(flag, `${suite}: obsolete or unknown database opt-in`).toMatch(
        /^OPENMAPX_RUN_(DATABASE|RESTORE_DATABASE)_TESTS$/,
      );
      const owners = Object.entries(groups).flatMap(([group, selectors]) =>
        selectors.filter((selector) => matchesGlob(suite, selector)).map(() => group),
      );
      expect(owners, `${suite}: missing or duplicate database group`).toHaveLength(1);
      const [owner] = owners;
      if (owner !== undefined && owner !== "export-restore") {
        expect(command(owner).env[flag], `${suite}: opt-in must be enabled`).toBe("1");
      }
      expect(source, suite).not.toContain("process.env.CI");
      expect(source, suite).not.toContain("context.skip");
      expect(source, suite).not.toContain("SKIP_TESTCONTAINERS");
    }
    const registered = Object.values(groups).flat();
    expect(registered.length).toBe(new Set(registered).size);
    expect(registered.slice().sort()).toEqual(
      [...new Set(inventory.map(({ suite }) => suite))].sort(),
    );
  });

  it("requires the extension-store fixture in api-privacy with production-pinned image preparation", () => {
    expect(groups["api-privacy"]).toEqual(
      expect.arrayContaining([
        "apps/api/src/services/__tests__/extension-store-valkey.test.ts",
        "apps/api/src/services/__tests__/cache-invalidation.valkey.test.ts",
        "apps/api/src/services/provider-health/__tests__/index.valkey.test.ts",
        "apps/api/src/routes/__tests__/admin-cache.valkey.test.ts",
        "apps/api/src/services/upstream-runtime/__tests__/otp.valkey.test.ts",
        "apps/api/src/services/upstream-runtime/__tests__/mbta.valkey.test.ts",
        "apps/api/src/services/upstream-runtime/__tests__/shared-admission.valkey.test.ts",
      ]),
    );
    const workflow = read(".github/workflows/ci.yml");
    const step = workflow
      .split("      - name: Pull the pinned extension-store Valkey image")[1]
      ?.split("      - name:")[0];
    expect(step).toContain("if: matrix.group == 'api-privacy'");
    expect(step).toContain("./services/redis/service.json");
    expect(step).toContain('docker pull --quiet "$image" && exit 0');
    expect(step).toContain("exit 1");
  });

  it("keeps controller-wide export with the real backup and restore replay", () => {
    expect(groups["export-restore"]).toEqual([
      "apps/api/src/privacy/controller-wide-export-postgres.test.ts",
      "packages/cli/__tests__/backup-restore-postgres.integration.test.ts",
      "packages/cli/__tests__/backup-cancellation-postgres.integration.test.ts",
      "services/dawarich-app/restore-postgres.test.ts",
    ]);
  });

  it.each([...groupNames, "all"])("selects only the registered Vitest files for %s", (group) => {
    const selectors = (group === "all" ? allUnion() : groups[group]) ?? [];
    expect(selectors.length).toBeGreaterThan(0);
    const result = spawnSync(
      process.execPath,
      [
        resolve(root, "node_modules/vitest/vitest.mjs"),
        "list",
        "--project",
        "node",
        "--filesOnly",
        ...selectors,
        "--json",
      ],
      { cwd: root, encoding: "utf8", timeout: 15000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const selected = JSON.parse(result.stdout) as { file: string }[];
    expect(selected.map(({ file }) => file.replace(`${root}/`, "")).sort()).toEqual(
      selectors.slice().sort(),
    );
  });

  it.each([[["ingestoin"]], [["api-privacy", "--passWithNoTests"]]])(
    "rejects invalid CLI input %j",
    (args) => {
      const result = spawnSync(
        process.execPath,
        [resolve(root, "scripts/test-database.mjs"), ...args],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 5000,
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Unknown database test group|Usage: pnpm test:database/);
    },
  );

  it.each([undefined, "", "   "])(
    "requires an explicit database URL for shared-database groups: %j",
    (databaseUrl) => {
      for (const group of ["api-privacy", "export-restore", "all"]) {
        expect(() => command(group, { DATABASE_URL: databaseUrl })).toThrow(/DATABASE_URL/);
      }
    },
  );

  it.each([false, true])(
    "runs the actual launcher with fail-fast behavior: failing=%s",
    (failing) => {
      const temp = mkdtempSync(join(tmpdir(), "openmapx-db-bail-contract-"));
      try {
        mkdirSync(join(temp, "scripts"));
        mkdirSync(join(temp, "node_modules"));
        symlinkSync(resolve(root, "node_modules/vitest"), join(temp, "node_modules/vitest"), "dir");
        copyFileSync(
          resolve(root, "scripts/test-database.mjs"),
          join(temp, "scripts/test-database.mjs"),
        );
        for (const file of [
          "database-test-shards.mjs",
          "database-test-shards.json",
          "database-test-timings.json",
        ])
          copyFileSync(resolve(root, "scripts", file), join(temp, "scripts", file));
        writeFileSync(
          join(temp, "scripts/database-test-groups.json"),
          JSON.stringify({ ingestion: ["launcher.test.mjs"] }),
        );
        writeFileSync(
          join(temp, "vitest.config.mjs"),
          `export default { test: { projects: [{ test: { name: "node", include: ["*.test.mjs"] } }] } };`,
        );
        writeFileSync(
          join(temp, "launcher.test.mjs"),
          `
        import { it, expect } from "vitest";
        import { writeFileSync } from "node:fs";
        it("first", () => { expect(${failing}).toBe(false); });
        it("later", () => { writeFileSync("later-executed", "yes"); });
      `,
        );
        const result = spawnSync(
          process.execPath,
          [join(temp, "scripts/test-database.mjs"), "ingestion"],
          {
            env: {
              ...process.env,
              DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/openmapx_test",
              NO_COLOR: "1",
            },
            cwd: temp,
            encoding: "utf8",
            timeout: 15000,
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(failing ? 1 : 0);
        if (failing) {
          expect(result.stderr).toContain("AssertionError");
          expect(existsSync(join(temp, "later-executed"))).toBe(false);
        } else {
          expect(existsSync(join(temp, "later-executed"))).toBe(true);
          expect(result.stdout).toContain("2 passed");
        }
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it("propagates a failing test process to the CI step", () => {
    const temp = mkdtempSync(join(tmpdir(), "openmapx-db-exit-contract-"));
    try {
      mkdirSync(join(temp, "scripts"));
      const vitest = join(temp, "node_modules/vitest");
      mkdirSync(vitest, { recursive: true });
      copyFileSync(
        resolve(root, "scripts/test-database.mjs"),
        join(temp, "scripts/test-database.mjs"),
      );
      for (const file of [
        "database-test-shards.mjs",
        "database-test-shards.json",
        "database-test-timings.json",
      ])
        copyFileSync(resolve(root, "scripts", file), join(temp, "scripts", file));
      copyFileSync(groupsFile, join(temp, "scripts/database-test-groups.json"));
      writeFileSync(
        join(vitest, "package.json"),
        JSON.stringify({ exports: { "./package.json": "./package.json" } }),
      );
      // Stand in for the external test process, keeping the real launcher and OS exit status.
      writeFileSync(join(vitest, "vitest.mjs"), "process.exit(23);\n");
      const result = spawnSync(
        process.execPath,
        [join(temp, "scripts/test-database.mjs"), "ingestion"],
        {
          env: {
            ...process.env,
            DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/openmapx_test",
          },
          cwd: temp,
          encoding: "utf8",
          timeout: 5000,
        },
      );
      expect(result.status, result.stderr).toBe(23);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("runs export and restore suites without a retained-backup fixture", () => {
    const selected = command("export-restore", {
      DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/openmapx_test",
    });
    const exportRestore = groups["export-restore"];
    if (!exportRestore?.length) throw new Error("No export-restore database group");
    expect(selected.args).toEqual(expect.arrayContaining(exportRestore));
    expect(selected.env.OPENMAPX_REAL_BACKUP_FIXTURE).toBeUndefined();
  });

  it("runs several files at a time only where every worker has a database of its own", async () => {
    const url = "postgresql://postgres:secret@127.0.0.1:1/openmapx_test";
    const parallel = { DATABASE_URL: url, OPENMAPX_TEST_DATABASE_WORKERS: "3" };
    for (const group of ["api-privacy", "ingestion"]) {
      expect(command(group, parallel).args).toContain("--maxWorkers=3");
      expect(command(group).args).toContain("--maxWorkers=1");
    }
    for (const group of ["all", "export-restore", "crash-points", "crash-points-nightly"])
      expect(() => command(group, parallel), group).toThrow(/one file at a time/);
    for (const workers of ["0", "9", "many"])
      expect(() =>
        command("ingestion", { ...parallel, OPENMAPX_TEST_DATABASE_WORKERS: workers }),
      ).toThrow(/number from 1 to 8/);

    const step = parse(read(".github/workflows/ci.yml")).jobs.database.steps.find(
      (entry: { run?: string }) => entry.run?.startsWith("pnpm test:database"),
    );
    expect(step.env.OPENMAPX_TEST_DATABASE_WORKERS).toBe(
      `\${{ contains(fromJSON('["api-privacy", "ingestion"]'), matrix.group) && '4' || '1' }}`,
    );
    const setup = read("vitest.setup.node.ts");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the setup file's own template.
    expect(setup).toContain("url.pathname += `_w${process.env.VITEST_POOL_ID}`");
  });

  it("uses fresh, bounded worker names even for a 63-byte template and cleans up after a failed run", async () => {
    const source = "a".repeat(63);
    const url = `postgresql://postgres@localhost/${source}?sslmode=disable`;
    const env = command("ingestion", { DATABASE_URL: url }).env;
    const statements: string[] = [];
    const connect = (server: string) => {
      expect(server).toBe("postgresql://postgres@localhost/postgres?sslmode=disable");
      return {
        unsafe: async (statement: string) => void statements.push(statement),
        end: async () => {},
      };
    };
    const seen = new Set<string>();
    for (let run = 0; run < 2; run++) {
      statements.length = 0;
      await expect(
        withWorkerDatabases(env, 2, connect, (child: NodeJS.ProcessEnv) => {
          expect(child.DATABASE_URL).toBe(child.OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL);
          expect(child.DATABASE_URL).toBe(child.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL);
          const base = new URL(child.DATABASE_URL ?? "");
          expect(base.search).toBe("?sslmode=disable");
          const names = [1, 2].map((n) => `${base.pathname.slice(1)}_w${n}`);
          expect(statements).toEqual(
            names.map((name) => `CREATE DATABASE "${name}" TEMPLATE "${source}"`),
          );
          for (const name of names) {
            expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
            expect(name).not.toBe(source);
            seen.add(name);
          }
          throw new Error("test failed");
        }),
      ).rejects.toThrow("test failed");
      expect(statements).toHaveLength(4);
      for (const create of statements.slice(0, 2)) {
        const name = create.split('"')[1];
        expect(statements).toContain(`DROP DATABASE "${name}" WITH (FORCE)`);
      }
    }
    expect(seen.size).toBe(4);
    expect(env.DATABASE_URL).toBe(url);
  });

  it("never drops a database it failed to create", async () => {
    const statements: string[] = [];
    const connect = () => ({
      unsafe: async (statement: string) => {
        statements.push(statement);
        if (statements.length === 2) throw new Error("already exists");
      },
      end: async () => {},
    });
    await expect(
      withWorkerDatabases(command("ingestion").env, 2, connect, () => {
        throw new Error("unexpected run");
      }),
    ).rejects.toThrow("already exists");
    expect(statements).toHaveLength(3);
    expect(statements[0]).toMatch(/^CREATE DATABASE/);
    expect(statements[1]).toMatch(/^CREATE DATABASE/);
    expect(statements[2]).toBe(`DROP DATABASE "${statements[0]?.split('"')[1]}" WITH (FORCE)`);
  });

  it.each(['invalid"; DROP', "a".repeat(64), "ok?dbname=other", "ok?database=other"])(
    "checks every database before connecting for %s",
    async (path) => {
      const env = command("ingestion", {
        DATABASE_URL: "postgresql://postgres@localhost/valid",
        OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL: `postgresql://postgres@localhost/${path}`,
      }).env;
      await expect(
        withWorkerDatabases(
          env,
          2,
          () => {
            throw new Error("unexpected connection");
          },
          () => {},
        ),
      ).rejects.toThrow(/parallel database run/);
    },
  );

  it("runs the complete union serially with both opt-ins despite inherited disabling flags", () => {
    const selected = command("all", {
      DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:1/openmapx_test",
      OPENMAPX_RUN_DATABASE_TESTS: "0",
      OPENMAPX_RUN_RESTORE_DATABASE_TESTS: "0",
    });
    expect(selected.args.slice(0, 5)).toEqual([
      "run",
      "--project",
      "node",
      "--maxWorkers=1",
      "--bail=1",
    ]);
    expect(selected.args.slice(5).sort()).toEqual(allUnion().sort());
    expect(selected.env.OPENMAPX_RUN_DATABASE_TESTS).toBe("1");
    expect(selected.env.OPENMAPX_RUN_RESTORE_DATABASE_TESTS).toBe("1");
  });
});
