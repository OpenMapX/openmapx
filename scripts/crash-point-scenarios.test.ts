import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { attentionUpsertStatement } from "@openmapx/core/attention";
import { releaseHelperRunArgs } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  changesStack,
  isDatabaseFingerprintRead,
  OPERATOR_CLI_ENTRY,
  operatorLaunch,
  releaseHelperLaunch,
} from "../apps/api/src/services/__tests__/crash-points/support/effects";
import {
  type ContainerRecord,
  DUMP_MARKER,
  FakeDockerEngine,
} from "../apps/api/src/services/__tests__/crash-points/support/engine";
import {
  copyKeptEvidence,
  keptEvidence,
} from "../apps/api/src/services/__tests__/crash-points/support/evidence";
import { FaultProxy } from "../apps/api/src/services/__tests__/crash-points/support/fault-proxy";
import {
  parseGoTemplate,
  renderGoTemplate,
} from "../apps/api/src/services/__tests__/crash-points/support/go-template";
import {
  commandLaunchers,
  reportedApply,
} from "../apps/api/src/services/__tests__/crash-points/support/launchers";
import {
  containedIdentity,
  mountProgram,
  writeContainerIdentity,
} from "../apps/api/src/services/__tests__/crash-points/support/sandbox";
import { readHostUpdateBackupDatabaseState } from "../packages/cli/src/lib/backup-common";
import { ownContainerId } from "../packages/cli/src/lib/host-attempt-takeover";
import { hostReleaseFence } from "../packages/cli/src/lib/host-release-fence";
import { type LauncherContext, launcherRunArgs } from "../packages/cli/src/lib/launcher-reexec";
import {
  backupRestoredInput,
  finalRestoreTransactionScript,
  insertReplayMarkerScript,
  RESTORE_REPLAY_MARKER_QUERY,
} from "../packages/cli/src/lib/restore-replay";
import { failRestoredJobsSql } from "../packages/cli/src/lib/restored-job-cleanup";
import * as hostRollback from "../packages/cli/src/lib/rollback";

// The suite's import bans are Biome rules (biome.json, the crash-points
// overrides); this test keeps the known-failures registry honest.
const root = resolve(import.meta.dirname, "..");
const suite = "apps/api/src/services/__tests__/crash-points";
/** The scenarios of the nightly group, which never runs for a pull request. */
const NIGHTLY_SCENARIOS = [
  "migration-fails",
  "helper-killed-during-migration-rolled-back",
  "helper-killed-during-migration-committed",
  "unhealthy-api-after-migration-finish",
  "unhealthy-api-after-migration-revert",
  "unhealthy-agent",
  "rollback-fails",
  "soak-probe-failure",
  "host-restart-during-replace",
  "helper-interface-missing",
  "revert-image-removed",
  "operator-killed-during-backup",
];

it("drops the first complete reply even if the upstream was unavailable on the first attempt", async () => {
  let attempts = 0;
  const server = createServer((request, response) => {
    if (++attempts === 1) request.socket.destroy();
    else response.end("settled");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing test server address");
  const proxy = new FaultProxy(`http://127.0.0.1:${address.port}`);
  try {
    const url = await proxy.listen();
    const dropped = proxy.dropReply({ method: "POST", path: /^\/settle$/ });
    const settle = () => fetch(`${url}/settle`, { method: "POST" });
    await expect(settle()).rejects.toThrow();
    await expect(settle()).rejects.toThrow();
    expect(await dropped).toMatchObject({ status: 200, dropped: true });
    expect(await (await settle()).text()).toBe("settled");
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("crash-point known failures", () => {
  const scenarioFiles = readdirSync(resolve(root, suite, "scenarios"))
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => `${suite}/scenarios/${name}`);
  /** Every scenario declared with the suite's wrapper, by file and name. */
  const declared = scenarioFiles.flatMap((file) => {
    const source = ts.createSourceFile(
      file,
      readFileSync(resolve(root, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const names: { file: string; name: string | undefined }[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "crashScenario"
      ) {
        const [options] = node.arguments;
        const name =
          options && ts.isObjectLiteralExpression(options)
            ? options.properties.find(
                (property): property is ts.PropertyAssignment =>
                  ts.isPropertyAssignment(property) &&
                  ts.isIdentifier(property.name) &&
                  property.name.text === "name",
              )?.initializer
            : undefined;
        names.push({ file, name: name && ts.isStringLiteralLike(name) ? name.text : undefined });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return names;
  });
  const registry = JSON.parse(
    readFileSync(resolve(root, suite, "known-failures.json"), "utf8"),
  ) as Record<string, unknown>;

  it("declares one scenario per file through the wrapper, each with a literal name", () => {
    expect(scenarioFiles.length).toBeGreaterThan(0);
    for (const file of scenarioFiles) {
      const own = declared.filter((entry) => entry.file === file);
      expect(own, file).toHaveLength(1);
      expect(own[0]?.name, `${file}: name`).toEqual(expect.any(String));
      expect(readFileSync(resolve(root, file), "utf8"), file).not.toMatch(
        /(?<![\w.])(?:it|test|describe)(?:\.\w+)*\(/,
      );
    }
    const names = declared.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("runs each scenario in one crash-point group, the nightly ones only in crash-points-nightly", () => {
    const groups = JSON.parse(
      readFileSync(resolve(root, "scripts/database-test-groups.json"), "utf8"),
    ) as Record<string, string[]>;
    const required = new Set(groups["crash-points"]);
    const nightly = new Set(groups["crash-points-nightly"]);
    expect([...nightly].sort()).toEqual(
      NIGHTLY_SCENARIOS.map((name) => `${suite}/scenarios/${name}.test.ts`).sort(),
    );
    for (const file of scenarioFiles)
      expect(Number(required.has(file)) + Number(nightly.has(file)), file).toBe(1);
    for (const file of [...required, ...nightly]) expect(scenarioFiles, file).toContain(file);
  });

  it("names only existing scenarios, each with a reason and a failure signature", () => {
    const names = new Set(declared.map((entry) => entry.name));
    for (const [name, entry] of Object.entries(registry)) {
      expect(names.has(name), `known failure "${name}" names no scenario`).toBe(true);
      expect(entry, name).toEqual({ reason: expect.any(String), fails: expect.any(String) });
      const { reason, fails } = entry as { reason: string; fails: string };
      expect(reason.trim().length, `${name}: reason`).toBeGreaterThan(0);
      expect(fails.trim().length, `${name}: failure signature`).toBeGreaterThan(0);
      expect(() => new RegExp(fails), `${name}: failure signature`).not.toThrow();
    }
  });
});

// The suite's fake engine answers Docker `--format` arguments with its own
// interpreter, which refuses what it does not know. A template the roles start
// sending that it cannot read fails every scenario, and that suite runs only in
// the merge queue; this keeps the two in step on every pull request.
describe("crash-point engine templates", () => {
  /** Where the agent, the host CLI and the shared service code call Docker. */
  const templateRoots = ["apps/ops-agent/src", "packages/cli/src", "packages/core/src/services"];
  const templates = templateRoots.flatMap((directory) =>
    readdirSync(resolve(root, directory), { recursive: true, encoding: "utf8" })
      .filter(
        (name) =>
          name.endsWith(".ts") &&
          !name.endsWith(".test.ts") &&
          !name.endsWith(".d.ts") &&
          !/(^|\/)__(tests|fixtures)__\//.test(name),
      )
      .flatMap((name) => {
        const file = `${directory}/${name}`;
        const source = ts.createSourceFile(
          file,
          readFileSync(resolve(root, file), "utf8"),
          ts.ScriptTarget.Latest,
          true,
        );
        const found: { file: string; template: string }[] = [];
        const visit = (node: ts.Node) => {
          const text =
            ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
              ? node.text
              : ts.isTemplateExpression(node)
                ? node.head.text +
                  node.templateSpans.map((span) => `x${span.literal.text}`).join("")
                : undefined;
          if (text?.includes("{{")) found.push({ file, template: text });
          ts.forEachChild(node, visit);
        };
        visit(source);
        return found;
      }),
  );

  it("reads every Docker format template the roles send", () => {
    expect(templates.length).toBeGreaterThan(0);
    for (const { file, template } of templates)
      expect(() => parseGoTemplate(template), `${file}: ${template}`).not.toThrow();
  });

  it("renders with and else as Docker does, for a value present and absent", () => {
    const template = '{{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}}';
    expect(renderGoTemplate(template, { State: { Health: { Status: "healthy" } } })).toBe(
      '"healthy"',
    );
    expect(renderGoTemplate(template, { State: { Status: "running" } })).toBe('"none"');
  });

  it("calls a method with arguments, as a container list's Label", () => {
    const labels: Record<string, string> = { "openmapx.release-helper": "attempt-1" };
    const row = { Label: (name: string) => labels[name] ?? "", State: "running" };
    expect(renderGoTemplate('{{.Label "openmapx.release-helper"}} {{.State}}', row)).toBe(
      "attempt-1 running",
    );
    expect(renderGoTemplate('{{.Label "absent"}}|', row)).toBe("|");
    expect(() => renderGoTemplate('{{.State "x"}}', row)).toThrow(/not a method/);
  });

  it("keeps the arguments of a call written as a parenthesised action", () => {
    const dot = { Config: { Labels: { a: "1" } } };
    expect(renderGoTemplate('{{(index .Config.Labels "a")}}', dot)).toBe("1");
    expect(renderGoTemplate('{{json (index .Config.Labels "a")}}', dot)).toBe('"1"');
    expect(renderGoTemplate("{{(.Config.Labels.a)}}", dot)).toBe("1");
    expect(() => renderGoTemplate('{{(index .Config.Labels) "a"}}', dot)).toThrow(/parenthesised/);
  });
});

describe("crash-point docker-shim", () => {
  it("reaches the engine with the caller role from its config file even under composeEnvironment()", async () => {
    const shim = resolve(root, suite, "support/docker-shim.mjs");
    const received: Array<{ args: string[]; caller: string; env: Record<string, string> }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: 0, stdout: "ok\n", stderr: "" }));
      });
    });
    await new Promise<void>((resolveListen) =>
      server.listen(0, "127.0.0.1", () => resolveListen()),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server address unavailable");
    const temp = mkdtempSync(join(tmpdir(), "openmapx-docker-shim-"));
    const configPath = join(temp, "shim.json");
    writeFileSync(
      configPath,
      JSON.stringify({ engine: `http://127.0.0.1:${address.port}/`, role: "helper" }),
    );
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [shim, "--openmapx-crash-config", configPath, "compose", "config", "-q"],
        {
          env: services.composeEnvironment({
            PATH: process.env.PATH,
            HOME: temp,
            DOMAIN: "leaked.invalid",
            OPENMAPX_CRASH_DOCKER_ENGINE: "http://127.0.0.1:1/",
            OPENMAPX_CRASH_ROLE: "wrong",
          }),
          encoding: "utf8",
        },
      );
      expect(stdout).toBe("ok\n");
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        args: ["compose", "config", "-q"],
        caller: "helper",
      });
      expect(received[0]?.env).not.toHaveProperty("DOMAIN");
      expect(received[0]?.env).not.toHaveProperty("OPENMAPX_CRASH_DOCKER_ENGINE");
      expect(received[0]?.env).not.toHaveProperty("OPENMAPX_CRASH_ROLE");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("forwards a restore's input and leaves a backup's open stdin unread", async () => {
    const shim = resolve(root, suite, "support/docker-shim.mjs");
    const received: Array<{ args: string[]; stdin: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: 0, stdout: "", stderr: "" }));
      });
    });
    await new Promise<void>((resolveListen) =>
      server.listen(0, "127.0.0.1", () => resolveListen()),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server address unavailable");
    const temp = mkdtempSync(join(tmpdir(), "openmapx-docker-shim-"));
    const configPath = join(temp, "shim.json");
    writeFileSync(
      configPath,
      JSON.stringify({ engine: `http://127.0.0.1:${address.port}/`, role: "host-cli" }),
    );
    const run = (args: string[], input: string | null) =>
      new Promise<number | null>((resolveRun) => {
        const child = spawn(
          process.execPath,
          [shim, "--openmapx-crash-config", configPath, ...args],
          {
            stdio: ["pipe", "ignore", "ignore"],
          },
        );
        child.once("close", (code) => resolveRun(code));
        if (input !== null) child.stdin.end(input);
        // A backup's pg_dump keeps its stdin open until it ends.
        else child.once("close", () => child.stdin.destroy());
      });
    try {
      const exec = ["compose", "-p", "openmapx", "exec", "-T", "postgis"];
      expect(await run([...exec, "psql", "-v", "ON_ERROR_STOP=1"], "SELECT 1;\n")).toBe(0);
      expect(await run([...exec, "bash", "-c", "supervisor", "pg_dump"], null)).toBe(0);
      expect(received.map((request) => Buffer.from(request.stdin, "base64").toString())).toEqual([
        "SELECT 1;\n",
        "",
      ]);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

// The agent reads the database fingerprint with `docker compose exec` before
// every update. The engine must answer it, or each update retries it for five
// minutes and then refuses the release; and scenarios must not count it, or a
// release plan, as an effect of the update.
describe("crash-point engine database reads and release plans", () => {
  const infraDir = "/srv/openmapx/infra/docker";
  const stack = [
    "compose",
    "--project-name",
    "openmapx",
    "--project-directory",
    `${infraDir}/state/ops-agent/configuration/.base-cfg1_${"a".repeat(43)}`,
    "--env-file",
    `${infraDir}/.env`,
    "-f",
    `${infraDir}/state/ops-agent/configuration/generations/cfg1_${"a".repeat(43)}/docker-compose.generated.yml`,
  ];
  const postgis = (running: boolean): ContainerRecord => ({
    Id: "c".repeat(64),
    Name: "/openmapx-postgis-1",
    Created: "2026-12-01T00:00:00.000Z",
    Image: `sha256:${"d".repeat(64)}`,
    RestartCount: 0,
    Config: {
      Image: "postgis/postgis",
      Labels: {
        "com.docker.compose.project": "openmapx",
        "com.docker.compose.service": "postgis",
        "com.docker.compose.oneoff": "False",
      },
      Env: [],
      User: "",
      Hostname: "cccccccccccc",
      Cmd: [],
      Entrypoint: null,
    },
    State: {
      Status: running ? "running" : "exited",
      Running: running,
      Pid: running ? 100 : 0,
      ExitCode: 0,
      StartedAt: "2026-12-01T00:00:00.000Z",
      FinishedAt: "0001-01-01T00:00:00Z",
    },
    HostConfig: { Memory: 0, NanoCpus: 0, GroupAdd: null, RestartPolicy: { Name: "always" } },
    Mounts: [],
    service: "postgis",
  });

  async function withEngine(
    running: boolean,
    test: (input: {
      fenceSessions: string[][];
      invoke(
        args: string[],
        caller?: string,
      ): Promise<{ code: number; stdout?: string; stderr?: string }>;
      queries: { sql: string; timeZone?: string }[];
    }) => Promise<void>,
  ) {
    const fenceSessions: string[][] = [];
    const queries: { sql: string; timeZone?: string }[] = [];
    const engine = new FakeDockerEngine({
      realDocker: "/nonexistent/docker",
      startRole: async () => {},
      stopRole: async () => {},
      roleState: () => "running",
      runContainer: () => {
        throw new Error("No container runs here");
      },
      runReleaseFence: async (statements: string[]) => {
        fenceSessions.push(statements);
        return "fixture verdict";
      },
      queryDatabase: async (sql, options) => {
        queries.push({ sql, ...options });
        return [["1764000000000", "2|1765000000000"]];
      },
    });
    const container = postgis(running);
    engine.containers.set(container.Id, container);
    const url = await engine.listen();
    try {
      await test({
        queries,
        fenceSessions,
        invoke: async (args, caller = "agent") => {
          const response = await fetch(new URL("invoke", url), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ args, cwd: "/", pid: 1, caller, env: {}, stdin: "" }),
          });
          return (await response.json()) as { code: number; stdout?: string; stderr?: string };
        },
      });
    } finally {
      await engine.close();
    }
  }

  it("runs just the operator's complete release fence transactions in dedicated sessions", async () => {
    await withEngine(true, async ({ invoke, queries, fenceSessions }) => {
      const commands: string[][] = [];
      const runner = vi.spyOn(hostRollback, "cliComposeRunner").mockReturnValue(async (args) => {
        const command = [...stack, ...args];
        commands.push(command);
        const answer = await invoke(command, "launcher");
        if (answer.code !== 0) throw Error(answer.stderr);
        return { stdout: answer.stdout ?? "" };
      });
      const identity = {
        updateId: "6f1c2a3b-0d4e-4f5a-8b6c-7d8e9f0a1b2c",
        fromRevisionId: `cfg1_${"F".repeat(43)}`,
        manifestDigest: `sha256:${"f".repeat(64)}`,
        owner: {
          executor: "host-cli",
          principal: "host-cli",
          executionId: "0b9c8d7e-6f5a-4b3c-9d2e-1f0a9b8c7d6e",
          operationKey: `opk1_${"A".repeat(22)}`,
          operationFingerprint: "a".repeat(64),
          fingerprint: "b".repeat(64),
          deadlineAt: Date.now() + 60_000,
        },
      } as const;
      try {
        // The hook deliberately returns a non-verdict so these stop at parsing the answer.
        for (const invokeFence of [
          () => hostReleaseFence.prepare(identity),
          () => hostReleaseFence.verify(identity),
          () => hostReleaseFence.settle({ ...identity, outcome: "unused" }),
        ])
          await expect(invokeFence()).rejects.toThrow("unexpected answer");
        expect(fenceSessions).toHaveLength(3);
        expect(queries).toEqual([]);
        expect(fenceSessions[0]?.at(-2)).toBe("COMMIT");
        expect(fenceSessions[1]?.at(-1)).toBe("COMMIT");
        expect(fenceSessions[2]?.some((statement) => statement.startsWith("UPDATE "))).toBe(true);
        const prepare = commands[0] ?? [];
        expect(changesStack(prepare, [])).toBe(true);
        expect(changesStack(commands[1] ?? [], [])).toBe(false);
        const verify = commands[1] ?? [];
        const altered = verify.map((arg) => arg.replace("READ ONLY", "READ WRITE"));
        expect(altered).not.toEqual(verify);
        expect((await invoke(altered, "launcher")).code).not.toBe(0);
        for (const bad of [
          [...prepare, "-c", "SELECT 1"],
          prepare.map((arg) => arg.replace("status='prepared'", "status='settled'")),
          prepare.map((arg) => arg.replace("postgres", "other")),
          prepare.map((arg) => arg.replace("BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT")),
          prepare.map((arg) => arg.replace("ON_ERROR_STOP=1", "ON_ERROR_STOP=0")),
          prepare.map((arg) => arg.replace(/decode\('([^']+)'/, "decode('e30='")),
        ]) {
          expect(bad).not.toEqual(prepare);
          expect((await invoke(bad, "launcher")).code).not.toBe(0);
        }
        expect((await invoke(prepare, "agent")).code).not.toBe(0);
        expect(fenceSessions).toHaveLength(3);
        expect(queries).toEqual([]);
      } finally {
        runner.mockRestore();
      }
    });
  });

  it("counts the host pre-update backup inspection as a read only for its exact query", async () => {
    await withEngine(true, async ({ invoke, queries }) => {
      let command: string[] = [];
      const runner = vi.spyOn(hostRollback, "cliComposeRunner").mockReturnValue(async (args) => {
        command = [...stack, ...args];
        const answer = await invoke(command, "launcher");
        return { stdout: answer.stdout ?? "" };
      });
      try {
        await expect(readHostUpdateBackupDatabaseState()).rejects.toThrow(
          "Unexpected backup database state output",
        );
        expect(queries).toHaveLength(1);
        expect(isDatabaseFingerprintRead(command)).toBe(true);
        expect(isDatabaseFingerprintRead([...command, "-c", "SELECT 1"])).toBe(false);
      } finally {
        runner.mockRestore();
      }
    });
  });

  it("reports the Compose version without the banner for hash comparisons", async () => {
    await withEngine(true, async ({ invoke }) => {
      const short = await invoke(["compose", "version", "--short"]);
      expect(short.code).toBe(0);
      expect(short.stdout?.trim()).toMatch(/^\d+\.\d+\.\d+$/);
      const full = await invoke(["compose", "version"]);
      expect(full.stdout?.trim()).toBe(`Docker Compose version v${short.stdout?.trim()}`);
    });
  });

  it("answers the agent's fingerprint read from the database, in UTC", async () => {
    await withEngine(true, async ({ invoke, queries }) => {
      const fingerprint = await services.readDatabaseFingerprint(infraDir, {
        retryForMs: 0,
        run: async (args) => {
          const answer = await invoke([...stack, ...args]);
          if (answer.code !== 0) throw new Error(answer.stderr);
          return { stdout: answer.stdout ?? "" };
        },
      });
      expect(fingerprint).toEqual({
        newestMigrationAt: 1764000000000,
        extensionMigrations: { count: 2, newestAppliedAt: 1765000000000 },
      });
      expect(queries).toHaveLength(1);
      expect(queries[0]?.sql).toContain("drizzle.__drizzle_migrations");
      expect(queries[0]?.timeZone).toBe("UTC");
    });
  });

  it("refuses a stopped database and any exec it does not model", async () => {
    await withEngine(false, async ({ invoke }) => {
      const answer = await invoke([...stack, "exec", "-T", "postgis", "psql", "-At", "-c", "1"]);
      expect(answer).toMatchObject({ code: 1, stderr: 'service "postgis" is not running\n' });
    });
    await withEngine(true, async ({ invoke, queries }) => {
      for (const command of [
        ["exec", "-T", "postgis", "psql", "-At", "-f", "/tmp/script.sql"],
        ["exec", "-T", "postgis", "psql", "-c", "SELECT 1"],
        ["exec", "-T", "postgis", "pg_dump", "openmapx"],
        ["exec", "-T", "api", "psql", "-At", "-c", "SELECT 1"],
      ])
        expect((await invoke([...stack, ...command])).code).toBe(125);
      expect(queries).toEqual([]);
    });
  });

  it("lists containers by one label's value, as the agent finds running release helpers", async () => {
    await withEngine(true, async ({ invoke }) => {
      const listed = await invoke([
        "container",
        "ls",
        "--all",
        "--no-trunc",
        "--filter",
        "label=com.docker.compose.service",
        "--format",
        '{{.Label "com.docker.compose.service"}} {{.State}}',
      ]);
      expect(listed).toMatchObject({ code: 0, stdout: "postgis running\n" });
    });
  });

  it("fails an inspect naming a removed container after printing the ones it found, as Docker does", async () => {
    await withEngine(true, async ({ invoke }) => {
      const gone = "e".repeat(64);
      const answer = await invoke([
        "container",
        "inspect",
        "--format",
        "{{json .Id}} {{.State.Status}}",
        "c".repeat(64),
        gone,
      ]);
      expect(answer).toEqual({
        code: 1,
        stdout: `"${"c".repeat(64)}" running\n`,
        stderr: `Error response from daemon: No such container: ${gone}\n`,
      });
      expect(
        (await invoke(["container", "inspect", "--format", "{{.State.Status}}", "c".repeat(64)]))
          .code,
      ).toBe(0);
    });
  });

  it("fails a template naming a key the container's raw JSON lacks, unless index reads it", async () => {
    await withEngine(true, async ({ invoke }) => {
      const id = "c".repeat(64);
      // `.Id` sends the template to Docker's raw-JSON pass; postgis here has no healthcheck.
      const missing = await invoke([
        "container",
        "inspect",
        "--format",
        "{{json .Id}} {{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}}",
        id,
      ]);
      expect(missing.code).toBe(1);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toMatch(/map has no entry for key "Health"/);
      const indexed = await invoke([
        "container",
        "inspect",
        "--format",
        '{{json .Id}} {{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}',
        id,
      ]);
      expect(indexed).toEqual({ code: 0, stdout: `"${id}" null\n` });
      // Without `.Id` the typed pass renders an absent health as empty.
      const typed = await invoke([
        "container",
        "inspect",
        "--format",
        "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
        id,
      ]);
      expect(typed).toEqual({ code: 0, stdout: "running none\n" });
    });
  });

  it("counts neither the fingerprint read nor a release plan as an effect, but an update's helper launch", async () => {
    let read: string[] = [];
    await services.readDatabaseFingerprint(infraDir, {
      retryForMs: 0,
      run: async (args) => {
        read = [...args];
        return { stdout: "0|0|" };
      },
    });
    expect(isDatabaseFingerprintRead([...stack, ...read])).toBe(true);
    expect(changesStack([...stack, ...read], [])).toBe(false);
    const write = [...read.slice(0, -1), "DELETE FROM drizzle.__drizzle_migrations"];
    expect(isDatabaseFingerprintRead([...stack, ...write])).toBe(false);
    expect(changesStack([...stack, ...write], [])).toBe(true);
    const backupState = [...read.slice(0, -1), services.BACKUP_DATABASE_STATE_SQL];
    expect(isDatabaseFingerprintRead([...stack, ...backupState])).toBe(true);
    expect(changesStack([...stack, ...backupState], [])).toBe(false);
    expect(changesStack([...stack, "up", "-d", "api"], [])).toBe(true);

    const digest = "e".repeat(64);
    const attemptId = "0b3c6d2e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
    const launch = (attemptFile: string) =>
      releaseHelperRunArgs(
        {
          user: "1000:1000",
          groups: ["999"],
          dockerSocketSource: "/var/run/docker.sock",
          rootMounts: [{ source: infraDir, target: infraDir, readOnly: true }],
        },
        {
          rootDir: "/srv/openmapx",
          attemptId,
          attemptFile,
          helperImageId: `sha256:${"f".repeat(64)}`,
        },
      );
    const plan = launch(join(services.releasePlanDirectory(infraDir, digest), "attempt.json"));
    const name = `openmapx-release-helper-${attemptId}`;
    expect(changesStack(plan, [])).toBe(false);
    expect(changesStack(["container", "rm", "--force", name], [{ args: plan }])).toBe(false);
    expect(changesStack(["container", "stop", "-t", "60", name], [{ args: plan }])).toBe(false);
    expect(changesStack(["container", "rm", "--force", name], [])).toBe(true);
    const other = ["container", "rm", "--force", "openmapx-api-1"];
    expect(changesStack(other, [{ args: plan }])).toBe(true);
    const update = launch(
      join(services.releaseUpdateDirectory(infraDir, attemptId), "attempt-1.json"),
    );
    expect(changesStack(update, [])).toBe(true);
    expect(releaseHelperLaunch(update)).toBe(true);
    const resolveAttempt = launch(
      join(services.releaseUpdateDirectory(infraDir, attemptId), "attempt-2.json"),
    );
    expect(releaseHelperLaunch(resolveAttempt)).toBe(true);
    // Only an update's own attempt file counts; a launch that names another is no update.
    expect(
      releaseHelperLaunch(
        launch(join(services.releaseUpdateDirectory(infraDir, attemptId), "attempt.json")),
      ),
    ).toBe(false);
    const elsewhere = `OPENMAPX_RELEASE_HELPER_ATTEMPT=${join(infraDir, attemptId, "attempt-1.json")}`;
    expect(
      releaseHelperLaunch(
        update.map((arg) => (arg.startsWith("OPENMAPX_RELEASE_HELPER_ATTEMPT=") ? elsewhere : arg)),
      ),
    ).toBe(false);
    expect(
      releaseHelperLaunch(
        launch(join(services.releasePlanDirectory(infraDir, digest), "attempt-1.json")),
      ),
    ).toBe(false);
    expect(releaseHelperLaunch(plan)).toBe(false);
    expect(releaseHelperLaunch(["run", "--rm", "busybox", "true"])).toBe(false);
    expect(releaseHelperLaunch(["container", "rm", "--force", name])).toBe(false);
  });
});

// The nightly scenarios migrate, back up and restore the database and fail a
// probe inside the soak; these keep the engine's model of each in step.
describe("crash-point engine migrations, backups and probes", () => {
  const infraDir = "/srv/openmapx/infra/docker";
  const stack = ["compose", "--project-name", "openmapx", "-f", `${infraDir}/compose.yml`];
  type Answer = { code: number; stdout?: string; stderr?: string };

  function serviceContainer(service: string, running: boolean): ContainerRecord {
    return {
      Id: createHash("sha256").update(service).digest("hex"),
      Name: `/openmapx-${service}-1`,
      Created: "2026-12-01T00:00:00.000Z",
      Image: `sha256:${"d".repeat(64)}`,
      RestartCount: 0,
      Config: {
        Image: service,
        Labels: {
          "com.docker.compose.project": "openmapx",
          "com.docker.compose.service": service,
          "com.docker.compose.oneoff": "False",
        },
        Env: [],
        User: "",
        Hostname: service,
        Cmd: [],
        Entrypoint: null,
      },
      State: {
        Status: running ? "running" : "exited",
        Running: running,
        Pid: running ? 100 : 0,
        ExitCode: 0,
        StartedAt: "2026-12-01T00:00:00.000Z",
        FinishedAt: "0001-01-01T00:00:00Z",
        Health: { Status: "starting" },
      },
      HostConfig: { Memory: 0, NanoCpus: 0, GroupAdd: null, RestartPolicy: { Name: "always" } },
      Mounts: [],
      service,
    };
  }

  async function withEngine(
    test: (input: {
      engine: FakeDockerEngine;
      invoke(args: string[], stdin?: string): Promise<Answer>;
      restored: string[];
      oneOff: { signals: string[]; end(code: number): void };
    }) => Promise<void>,
    api: Record<string, string> = { image: "registry.test/api:1" },
  ) {
    const temp = mkdtempSync(join(tmpdir(), "omx-crash-engine-"));
    // `compose config` is the one command the engine leaves to the real CLI.
    const compose = join(temp, "docker");
    const model = JSON.stringify({ name: "openmapx", services: { api } });
    writeFileSync(
      compose,
      `#!/bin/sh\ncase "$*" in\n  *--hash*) echo "api 0123abcd" ;;\n  *) echo '${model}' ;;\nesac\n`,
      { mode: 0o755 },
    );
    const restored: string[] = [];
    const signals: string[] = [];
    let end: (code: number) => void = () => {};
    const engine = new FakeDockerEngine({
      realDocker: compose,
      startRole: async () => {},
      stopRole: async () => {},
      roleState: () => "running",
      runContainer: () => {
        throw new Error("No container runs here");
      },
      // The server's roles, and the live database's settings for the scratch one.
      queryDatabase: async (sql) =>
        sql === services.RESTORE_ROLES_QUERY
          ? [["0 1 openmapx_api"]]
          : sql.includes("OWNER TO")
            ? [["ALTER DATABASE openmapx__restore OWNER TO openmapx;"]]
            : [],
      runOneOff: () => {
        const ended = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
        end = (code) => ended.resolve({ code, stdout: "", stderr: "" });
        return {
          exited: ended.promise,
          kill(signal) {
            signals.push(signal);
            end(signal === "SIGKILL" ? 137 : 143);
          },
        };
      },
      dumpDatabase: async () => `${DUMP_MARKER}\n[["a","1764000000000"]]\n`,
      restoreDatabase: async (archive) => {
        restored.push(archive);
      },
    });
    engine.publishImage(["registry.test/api:1"]);
    engine.preload("registry.test/api:1");
    for (const container of [serviceContainer("postgis", true), serviceContainer("api", false)])
      engine.containers.set(container.Id, container);
    const url = await engine.listen();
    try {
      await test({
        engine,
        restored,
        oneOff: { signals, end: (code) => end(code) },
        invoke: async (args, stdin = "") => {
          const response = await fetch(new URL("invoke", url), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              args,
              cwd: temp,
              pid: 1,
              caller: "helper",
              env: {},
              stdin: Buffer.from(stdin).toString("base64"),
            }),
          });
          return (await response.json()) as Answer;
        },
      });
    } finally {
      await engine.close();
      rmSync(temp, { recursive: true, force: true });
    }
  }

  const migration = [
    ...stack,
    "run",
    "--rm",
    "-T",
    "--no-deps",
    "--pull",
    "never",
    "--label",
    "org.openmapx.migration=api",
    "--label",
    "org.openmapx.migration.update=0b3c6d2e-4f5a-4b6c-8d7e-9f0a1b2c3d4e",
    "api",
    "node",
    "--import",
    "tsx/esm",
    "dist/migrate.js",
  ];
  const migrations = [
    "container",
    "ls",
    "--all",
    "--no-trunc",
    "--quiet",
    "--filter",
    "label=com.docker.compose.project=openmapx",
    "--filter",
    "label=org.openmapx.migration=api",
  ];

  it("runs a migration as a labelled one-off container that docker stop ends and --rm removes", async () => {
    await withEngine(async ({ invoke, oneOff }) => {
      const run = invoke(migration);
      let ids: string[] = [];
      for (let poll = 0; poll < 100 && ids.length === 0; poll++) {
        ids = ((await invoke(migrations)).stdout ?? "").split(/\s+/).filter(Boolean);
        if (ids.length === 0) await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      }
      expect(ids).toHaveLength(1);
      // A one-off container is no service container of the project.
      expect((await invoke([...stack, "ps", "--format", "json"])).stdout).not.toContain(
        "org.openmapx.migration",
      );
      expect((await invoke(["stop", "-t", "60", ...ids])).code).toBe(0);
      expect(oneOff.signals).toEqual(["SIGTERM"]);
      expect((await run).code).toBe(143);
      expect((await invoke(migrations)).stdout).toBe("");
    });
    await withEngine(async ({ invoke, oneOff }) => {
      const run = invoke(migration);
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      oneOff.end(0);
      expect((await run).code).toBe(0);
    });
  });

  it("writes a backup's dump and puts it back with a restore's swap of the scratch database", async () => {
    await withEngine(async ({ invoke, restored }) => {
      const dump = await invoke([
        ...stack,
        "exec",
        "-T",
        "-e",
        "PGTZ=UTC",
        "postgis",
        "bash",
        "-c",
        "supervisor",
        "openmapx-backup-pg-dump",
        "token1",
        "pg_dump",
        "--format=custom",
        "-U",
        "postgres",
        "openmapx",
      ]);
      expect(dump.code).toBe(0);
      expect(dump.stderr).toContain("token1 DONE 0\n");
      const archive = dump.stdout ?? "";
      expect(archive.startsWith(DUMP_MARKER)).toBe(true);
      const container: services.RestoreContainer = {
        async run(command, stdin, catalogsOnly) {
          const answer = await invoke(
            [
              ...stack,
              "exec",
              "-T",
              "-e",
              "PGTZ=UTC",
              ...(catalogsOnly ? ["-e", `PGOPTIONS=${services.SUPERUSER_PGOPTIONS}`] : []),
              "postgis",
              ...command,
            ],
            stdin === undefined ? "" : "input" in stdin ? stdin.input : stdin.preamble + archive,
          );
          return {
            exitCode: answer.code,
            stdout: answer.stdout ?? "",
            stderr: answer.stderr ?? "",
          };
        },
      };
      const passes = await services.planArchiveRestore(container, "postgres");
      expect(passes).toEqual([]);
      expect(restored).toEqual([]);
      const markerRead = [
        ...stack,
        "exec",
        "-T",
        "postgis",
        "psql",
        "-X",
        "-U",
        "openmapx_api",
        "-d",
        "openmapx",
        "-v",
        "ON_ERROR_STOP=1",
        "-At",
        "-c",
        RESTORE_REPLAY_MARKER_QUERY,
      ];
      const kept = await services.restoreIntoScratchDatabase(container, {
        superuser: "postgres",
        db: "openmapx",
        load: async (scratch) => {
          await services.restoreArchivePasses(container, passes, "postgres", scratch);
          const marked = await container.run(
            ["psql", "-X", "-U", "openmapx_api", "-d", scratch, "-v", "ON_ERROR_STOP=1"],
            { input: insertReplayMarkerScript("it's-b1") },
          );
          expect(marked.exitCode).toBe(0);
          // The marker stays in the scratch database until the swap.
          expect((await invoke(markerRead)).stdout).toBe("");
        },
      });
      expect(kept).toBe(false);
      expect(restored).toEqual([archive]);
      const marker = JSON.parse((await invoke(markerRead)).stdout ?? "") as {
        backup: string;
        restoredAt: string;
      };
      expect(marker.backup).toBe("it's-b1");
      expect(marker.restoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      // Swapping in another database without a marker leaves the platform's marker.
      const otherPasses = await services.planArchiveRestore(container, "postgres");
      expect(
        await services.restoreIntoScratchDatabase(container, {
          superuser: "postgres",
          db: "openmapx_other",
          load: (scratch) =>
            services.restoreArchivePasses(container, otherPasses, "postgres", scratch),
        }),
      ).toBe(false);
      expect(JSON.parse((await invoke(markerRead)).stdout ?? "")).toEqual(marker);
      const otherRead = markerRead.with(markerRead.indexOf("-d") + 1, "openmapx_other");
      expect((await invoke(otherRead)).stdout).toBe("");
      const close = (restoredAtIso: string, database = "openmapx") =>
        invoke(
          [...stack, "exec", "-T", "postgis", "psql", "-X", "-U", "openmapx_api", "-d", database],
          finalRestoreTransactionScript({
            restoredAtIso,
            audit: { backup: marker.backup, createdAt: null },
            attention: attentionUpsertStatement(
              backupRestoredInput({
                backup: marker.backup,
                restoredAtIso,
                createdAt: null,
                extensionDrift: [],
              }),
            ),
          }),
        );
      // Only the marker the restore read is cleared.
      expect((await close("2000-01-01T00:00:00.000000Z")).code).toBe(3);
      // Only in the database that holds it.
      expect((await close(marker.restoredAt, "openmapx_other")).code).toBe(3);
      expect(JSON.parse((await invoke(markerRead)).stdout ?? "")).toEqual(marker);
      expect((await close(marker.restoredAt)).code).toBe(0);
      expect((await invoke(markerRead)).stdout).toBe("");
      expect((await close(marker.restoredAt)).code).toBe(3);
      expect(
        (await invoke(["info", "--format", "{{.Driver}}"])).stdout,
        "a storage driver whose filesystem is not measured",
      ).toBe("vfs\n");
      // Closing the jobs a backup caught in progress changes nothing the ledger holds.
      expect(
        (
          await invoke(
            [...stack, "exec", "-T", "postgis", "psql", "-U", "openmapx_api", "-d", "openmapx"],
            failRestoredJobsSql(),
          )
        ).code,
      ).toBe(0);
      expect(restored).toHaveLength(2);
      expect(
        (
          await invoke(
            [...stack, "exec", "-T", "postgis", "psql", "-d", "openmapx"],
            "DROP TABLE drizzle.__drizzle_migrations;",
          )
        ).code,
      ).toBe(125);
    });
  });

  it("refuses an archive it did not write and a swap without a listed archive", async () => {
    await withEngine(async ({ invoke }) => {
      const listing = [...stack, "exec", "-T", "postgis", "pg_restore", "--list", "--section=data"];
      expect((await invoke(listing, "PGDMP real archive")).code).toBe(1);
      expect(
        (
          await invoke(
            [...stack, "exec", "-T", "postgis", "psql", "-d", "postgres", "--single-transaction"],
            services.databaseSwapSql("openmapx"),
          )
        ).code,
      ).toBe(1);
    });
  });

  it("fails a probe after a container became healthy and keeps it healthy", async () => {
    await withEngine(async ({ engine, invoke }) => {
      engine.probeFailures.set("api", 50);
      const api = createHash("sha256").update("api").digest("hex");
      expect((await invoke(["start", api])).code).toBe(0);
      const state = async () =>
        JSON.parse(
          (await invoke(["container", "inspect", "--format", "{{json .State}}", api])).stdout ??
            "{}",
        ) as { Health?: { Status: string; Log?: { ExitCode: number; Start: string }[] } };
      expect((await state()).Health?.Log).toBeUndefined();
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
      const health = (await state()).Health;
      expect(health?.Status).toBe("healthy");
      expect(health?.Log?.map((probe) => probe.ExitCode)).toEqual([1]);
    });
  });

  it("starts a container unhealthy when a rule accepts it, and removes an image locally", async () => {
    await withEngine(async ({ engine, invoke }) => {
      engine.unhealthyWhen.add((container) => container.service === "api");
      const api = createHash("sha256").update("api").digest("hex");
      expect((await invoke(["start", api])).code).toBe(0);
      expect(
        (await invoke(["container", "inspect", "--format", "{{.State.Health.Status}}", api]))
          .stdout,
      ).toBe("unhealthy\n");
      engine.removeImage("registry.test/api:1");
      expect((await invoke(["image", "inspect", "registry.test/api:1"])).code).toBe(1);
      expect((await invoke(["image", "pull", "registry.test/api:1"])).code).toBe(0);
      expect((await invoke(["image", "inspect", "registry.test/api:1"])).code).toBe(0);
    });
  });

  it.each([["--pull=never"], ["--pull", "never"]])(
    "refuses a missing image on plain create with %j",
    async (...pullFlags) => {
      await withEngine(async ({ engine, invoke }) => {
        expect(await invoke(["create", ...pullFlags, "missing:1", "true"])).toEqual({
          code: 1,
          stderr: "Error response from daemon: No such image: missing:1\n",
        });
        expect(engine.containers.size).toBe(2);
      });
    },
  );

  it.each([["--pull=never"], ["--pull", "never"]])(
    "creates a container from a present image with %j",
    async (...pullFlags) => {
      await withEngine(async ({ invoke }) => {
        const answer = await invoke(["create", ...pullFlags, "registry.test/api:1", "true"]);
        expect(answer.code).toBe(0);
        expect(
          (
            await invoke([
              "container",
              "inspect",
              "--format",
              "{{.Config.Image}}",
              answer.stdout?.trim() ?? "",
            ])
          ).stdout,
        ).toBe("registry.test/api:1\n");
      });
    },
  );

  it("keeps present images in a mixed inspect response and supports explicit platform pulls", async () => {
    await withEngine(async ({ engine, invoke }) => {
      const local = engine.preload("registry.test/api:1");
      const answer = await invoke(["image", "inspect", "missing:1", "registry.test/api:1"]);
      expect(answer.code).toBe(1);
      expect(JSON.parse(answer.stdout ?? "[]").map((image: { Id: string }) => image.Id)).toEqual([
        local,
      ]);
      expect(answer.stderr).toContain("No such image: missing:1");
      expect((await invoke(["image", "inspect", local])).code).toBe(0);
      engine.removeImage("registry.test/api:1");
      expect((await invoke(["image", "inspect", local])).code).toBe(1);
      expect(
        (await invoke(["image", "pull", "--platform", "linux/amd64", "registry.test/api:1"])).code,
      ).toBe(0);
      expect((await invoke(["image", "inspect", local])).code).toBe(0);
    });
  });

  it("refuses a missing image of a service whose pull_policy is never, as Compose does", async () => {
    await withEngine(
      async ({ engine, invoke }) => {
        engine.removeImage("registry.test/api:1");
        const up = await invoke([...stack, "up", "-d", "--no-deps", "api"]);
        expect(up.code).toBe(1);
        expect(up.stderr).toContain("registry.test/api:1");
        const create = await invoke([...stack, "create", "api"]);
        expect(create.code).toBe(1);
        const run = await invoke([...stack, "run", "--rm", "-T", "api", "true"]);
        expect(run).toEqual({
          code: 1,
          stderr: "Error response from daemon: No such image: registry.test/api:1\n",
        });
        // Nothing was localized from the registry.
        expect((await invoke(["image", "inspect", "registry.test/api:1"])).code).toBe(1);
      },
      { image: "registry.test/api:1", pull_policy: "never" },
    );
  });
});

describe("crash-point engine containers started with docker run", () => {
  /** A command that ends on SIGKILL and, unless it ignores it, on SIGTERM. */
  function command(options: { ignoresTerm: boolean }) {
    const ended = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
    const signals: string[] = [];
    return {
      signals,
      ended: ended.promise,
      process: {
        exited: ended.promise,
        kill(signal: "SIGTERM" | "SIGKILL") {
          signals.push(signal);
          if (signal === "SIGKILL") ended.resolve({ code: 137, stdout: "", stderr: "" });
          else if (!options.ignoresTerm) ended.resolve({ code: 0, stdout: "", stderr: "" });
        },
      },
    };
  }

  async function withRun(
    options: { ignoresTerm: boolean },
    test: (input: {
      invoke(args: string[]): Promise<{ code: number; stdout?: string; stderr?: string }>;
      signals: string[];
    }) => Promise<void>,
  ) {
    const running = command(options);
    const engine = new FakeDockerEngine({
      realDocker: "/nonexistent/docker",
      startRole: async () => {},
      stopRole: async () => {},
      roleState: () => "running",
      runContainer: () => running.process,
      queryDatabase: async () => [],
    });
    engine.publishImage(["registry.test/helper:1"]);
    engine.preload("registry.test/helper:1");
    const url = await engine.listen();
    const invoke = async (args: string[]) => {
      const response = await fetch(new URL("invoke", url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ args, cwd: "/", pid: 1, caller: "agent", env: {}, stdin: "" }),
      });
      return (await response.json()) as { code: number; stdout?: string; stderr?: string };
    };
    try {
      const started = await invoke([
        "run",
        "--detach",
        "--name",
        "helper",
        "registry.test/helper:1",
        "node",
        "helper.mjs",
      ]);
      expect(started.code).toBe(0);
      await test({ invoke, signals: running.signals });
    } finally {
      await engine.close();
    }
  }

  const state = ["container", "ls", "--all", "--format", "{{.Names}} {{.State}}"];

  it("stops the command with SIGTERM and keeps its exit code", async () => {
    await withRun({ ignoresTerm: false }, async ({ invoke, signals }) => {
      expect((await invoke(state)).stdout).toBe("helper running\n");
      expect((await invoke(["stop", "-t", "60", "helper"])).code).toBe(0);
      expect(signals).toEqual(["SIGTERM"]);
      expect((await invoke(state)).stdout).toBe("helper exited\n");
      expect((await invoke(["container", "wait", "helper"])).stdout).toBe("0\n");
    });
  });

  it("sends SIGKILL once a stop's grace period passed", async () => {
    await withRun({ ignoresTerm: true }, async ({ invoke, signals }) => {
      expect((await invoke(["container", "stop", "-t", "1", "helper"])).code).toBe(0);
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect((await invoke(["container", "wait", "helper"])).stdout).toBe("137\n");
    });
  });

  it("kills the command, and a forced removal kills it too", async () => {
    await withRun({ ignoresTerm: true }, async ({ invoke, signals }) => {
      expect((await invoke(["kill", "helper"])).code).toBe(0);
      expect(signals).toEqual(["SIGKILL"]);
      expect((await invoke(state)).stdout).toBe("helper exited\n");
    });
    await withRun({ ignoresTerm: true }, async ({ invoke, signals }) => {
      expect((await invoke(["rm", "-f", "helper"])).code).toBe(0);
      expect(signals).toEqual(["SIGKILL"]);
      expect((await invoke(state)).stdout).toBe("");
    });
  });
});

// The crash-point suite runs the operator's commands through the launcher the
// release prints: the script's `docker run` of the bundled CLI and the CLI's
// own re-execution in the candidate's image. These keep the engine, the
// effect count and the container identity the CLI reads in step with them.
describe("crash-point operator launcher", () => {
  it("reads only the exact release from launcher output, including punctuation", () => {
    const id = "77777777-7777-4777-8777-777777777777";
    const output = (release: string) =>
      `Applying ${release} as update ${id}\nThe update ${id} to ${release} ended committed.`;
    expect(reportedApply(output("1.2.3+dev"), "1.2.3+dev")).toEqual({
      updateId: id,
      outcome: "committed",
    });
    expect(reportedApply(output("1.2.33dev"), "1.2.3+dev")).toEqual({
      updateId: null,
      outcome: null,
    });
    expect(reportedApply(output("1.2.3"), "1.2.3+dev")).toEqual({ updateId: null, outcome: null });
  });

  const rootDir = "/srv/openmapx";
  const current = `registry.test/openmapx/ops-agent@sha256:${"a".repeat(64)}`;
  const candidate = `registry.test/openmapx/ops-agent@sha256:${"b".repeat(64)}`;
  const release = `sha256:${"c".repeat(64)}`;
  const context: LauncherContext = {
    version: 1,
    image: current,
    release: null,
    rootDir,
    cwd: rootDir,
    user: "1000:1000",
    dockerGid: 999,
    tty: false,
  };
  const argv = ["update", "apply", "--release-id", "r1", "--digest", "d".repeat(64)];
  /** The launcher script's own `docker run`, as its `launch` function builds it for `argv`. */
  const scriptRun = [
    "run",
    "--rm",
    "-i",
    "--network",
    "host",
    "--user",
    context.user,
    "--group-add",
    String(context.dockerGid),
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    "-v",
    `${rootDir}:${rootDir}`,
    "-w",
    rootDir,
    "-e",
    `OPENMAPX_ROOT_DIR=${rootDir}`,
    "-e",
    "OPENMAPX_LAUNCHER_VERSION=1",
    "-e",
    `OPENMAPX_LAUNCHER_IMAGE=${current}`,
    "-e",
    `INIT_CWD=${rootDir}`,
    "--entrypoint",
    "/sbin/tini",
    current,
    "--",
    "node",
    OPERATOR_CLI_ENTRY,
    ...argv,
  ];
  const reexec = launcherRunArgs(context, { image: candidate, release, argv });

  it("runs the CLI entry the launcher script and its re-execution name", () => {
    const script = readFileSync(resolve(root, "packages/cli/launcher/openmapx"), "utf8");
    expect(script).toContain(`\nCLI_ENTRY=${OPERATOR_CLI_ENTRY}\n`);
    expect(script).toContain(
      'set -- --entrypoint /sbin/tini "$run_image" -- node "$CLI_ENTRY" "$@"',
    );
    expect(script).toContain('set -- run --rm -i "$@"');
    expect(reexec.slice(reexec.indexOf("--entrypoint"))).toEqual([
      "--entrypoint",
      "/sbin/tini",
      candidate,
      "--",
      "node",
      OPERATOR_CLI_ENTRY,
      ...argv,
    ]);
  });

  it("counts neither the launcher's run of the CLI nor a re-execution as an effect", () => {
    for (const args of [scriptRun, reexec]) {
      expect(operatorLaunch(args), args.join(" ")).toBe(true);
      expect(changesStack(args, []), args.join(" ")).toBe(false);
    }
    // The same command without the image's init, or in a plain container, is a stack change.
    const withoutInit = scriptRun.filter((arg) => arg !== "--entrypoint" && arg !== "/sbin/tini");
    expect(operatorLaunch(withoutInit)).toBe(false);
    expect(operatorLaunch(["run", "--rm", "busybox", "node", OPERATOR_CLI_ENTRY])).toBe(false);
    expect(changesStack(["run", "--rm", "busybox", "node", OPERATOR_CLI_ENTRY], [])).toBe(true);
  });

  async function withLauncherEngine(
    test: (input: {
      engine: FakeDockerEngine;
      invoke(args: string[]): Promise<{ code: number; stdout?: string; stderr?: string }>;
      started: Promise<ContainerRecord>;
      signals: string[];
      end(code: number): void;
    }) => Promise<void>,
  ) {
    const started = Promise.withResolvers<ContainerRecord>();
    const ended = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
    const signals: string[] = [];
    const engine = new FakeDockerEngine({
      realDocker: "/nonexistent/docker",
      startRole: async () => {},
      stopRole: async () => {},
      roleState: () => "running",
      runContainer: (container) => {
        started.resolve(container);
        return {
          exited: ended.promise,
          kill(signal) {
            signals.push(signal);
            if (signal === "SIGKILL") ended.resolve({ code: 137, stdout: "", stderr: "" });
          },
        };
      },
      queryDatabase: async () => [],
    });
    for (const image of [current, candidate]) {
      engine.publishImage([image]);
      engine.preload(image);
    }
    const url = await engine.listen();
    const invoke = async (args: string[]) => {
      const response = await fetch(new URL("invoke", url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          args,
          cwd: rootDir,
          pid: 1,
          caller: "launcher",
          env: {},
          stdin: "",
        }),
      });
      return (await response.json()) as { code: number; stdout?: string; stderr?: string };
    };
    try {
      await test({
        engine,
        invoke,
        started: started.promise,
        signals,
        end: (code) => ended.resolve({ code, stdout: "out\n", stderr: "" }),
      });
      expect(engine.unsupported).toEqual([]);
    } finally {
      await engine.close();
    }
  }

  it("runs a re-execution as a container of the candidate's image in the instance, as Docker would", async () => {
    await withLauncherEngine(async ({ engine, invoke, started, end }) => {
      const run = invoke(reexec);
      const container = await started;
      expect(container.Config).toMatchObject({
        User: context.user,
        WorkingDir: rootDir,
        Entrypoint: ["/sbin/tini"],
        Cmd: ["--", "node", OPERATOR_CLI_ENTRY, ...argv],
      });
      expect(container.Config.Env).toContain(`OPENMAPX_LAUNCHER_RELEASE=${release}`);
      expect(container.HostConfig.GroupAdd).toEqual(["999"]);
      expect(container.Mounts.map((mount) => [mount.Source, mount.Destination])).toEqual([
        ["/var/run/docker.sock", "/var/run/docker.sock"],
        [rootDir, rootDir],
      ]);
      // `docker inspect --format {{.State.Running}}`, as a takeover asks.
      const state = ["inspect", "--format", "{{.State.Running}}", container.Id];
      expect(await invoke(state)).toEqual({ code: 0, stdout: "true\n" });
      expect(engine.running(container.Id)).toBe(true);
      end(0);
      expect(await run).toMatchObject({ code: 0, stdout: "out\n" });
      // `--rm`: the ended container is gone, which a takeover reads as stopped.
      const gone = await invoke(state);
      expect(gone.code).toBe(1);
      expect(gone.stderr).toMatch(/no such container/i);
      expect(engine.running(container.Id)).toBe(false);
    });
  });

  it("delivers a stop's SIGTERM alone and ends the container on a kill", async () => {
    await withLauncherEngine(async ({ engine, invoke, started, signals }) => {
      const run = invoke(scriptRun);
      const container = await started;
      expect(container.Config.WorkingDir).toBe(rootDir);
      await engine.kill(container.Id, "SIGTERM");
      expect(signals).toEqual(["SIGTERM"]);
      expect(engine.running(container.Id)).toBe(true);
      await engine.kill(container.Id, "SIGKILL");
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect((await run).code).toBe(137);
      expect(engine.running(container.Id)).toBe(false);
    });
  });

  it("marks a command it does not model in the trace, with its caller", async () => {
    const engine = new FakeDockerEngine({
      realDocker: "/nonexistent/docker",
      startRole: async () => {},
      stopRole: async () => {},
      roleState: () => "running",
      runContainer: () => {
        throw new Error("No container runs here");
      },
      queryDatabase: async () => [],
    });
    const url = await engine.listen();
    try {
      const response = await fetch(new URL("invoke", url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          args: ["swarm", "init"],
          cwd: rootDir,
          pid: 1,
          caller: "launcher",
          env: {},
          stdin: "",
        }),
      });
      expect(((await response.json()) as { code: number }).code).toBe(125);
      expect(engine.trace.at(-1)).toMatchObject({
        caller: "launcher",
        args: ["swarm", "init"],
        unsupported: true,
      });
      expect(engine.unsupported).toEqual(["swarm init"]);
    } finally {
      await engine.close();
    }
  });

  it("names an operator command from the shim's config, which composeEnvironment() cannot strip", async () => {
    const shim = resolve(root, suite, "support/docker-shim.mjs");
    const received: Array<{ caller: string; commandId?: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: 0, stdout: "", stderr: "" }));
      });
    });
    await new Promise<void>((resolveListen) =>
      server.listen(0, "127.0.0.1", () => resolveListen()),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server address unavailable");
    const temp = mkdtempSync(join(tmpdir(), "omx-crash-command-shim-"));
    try {
      const engineUrl = `http://127.0.0.1:${address.port}/`;
      for (const [name, config] of [
        ["command", { engine: engineUrl, role: "launcher", commandId: "operator-007" }],
        ["plain", { engine: engineUrl, role: "launcher" }],
      ] as const) {
        const configPath = join(temp, `${name}.json`);
        writeFileSync(configPath, JSON.stringify(config));
        await promisify(execFile)(
          process.execPath,
          [shim, "--openmapx-crash-config", configPath, "compose", "version"],
          { env: services.composeEnvironment({ PATH: process.env.PATH, HOME: temp }) },
        );
      }
      expect(received).toEqual([
        expect.objectContaining({ caller: "launcher", commandId: "operator-007" }),
        expect.objectContaining({ caller: "launcher" }),
      ]);
      expect(received[1]).not.toHaveProperty("commandId");
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("attributes both launcher levels to the command that started them, whose kill and timeout reach no other command's", async () => {
    const launched: Array<{
      containerId: string;
      commandId: string | null;
      caller: string;
      signals: string[];
    }> = [];
    const engine = new FakeDockerEngine({
      realDocker: "/nonexistent/docker",
      startRole: async () => {},
      stopRole: async () => {},
      roleState: () => "running",
      runContainer: (container, request) => {
        const ended = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
        const entry = {
          containerId: container.Id,
          commandId: request.commandId ?? null,
          caller: request.caller,
          signals: [] as string[],
        };
        launched.push(entry);
        return {
          exited: ended.promise,
          kill(signal) {
            entry.signals.push(signal);
            if (signal === "SIGKILL") ended.resolve({ code: 137, stdout: "", stderr: "" });
          },
        };
      },
      queryDatabase: async () => [],
    });
    for (const image of [current, candidate]) {
      engine.publishImage([image]);
      engine.preload(image);
    }
    const url = await engine.listen();
    const runs: Promise<unknown>[] = [];
    const start = async (args: string[], caller: string, commandId: string) => {
      const count = launched.length;
      let answered = false;
      runs.push(
        fetch(new URL("invoke", url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            args,
            cwd: rootDir,
            pid: 1,
            caller,
            commandId,
            env: {},
            stdin: "",
          }),
        }).then((response) => {
          answered = true;
          return response.json();
        }),
      );
      while (launched.length === count && !answered)
        await new Promise((wake) => setTimeout(wake, 5));
      expect(launched, `${caller} ${commandId} started no container`).toHaveLength(count + 1);
    };
    try {
      // A's launcher script and its re-execution in the candidate's image, then B's script.
      await start(scriptRun, "host-cli", "operator-001");
      await start(reexec, "launcher", "operator-001");
      await start(scriptRun, "host-cli", "operator-002");
      // The trace names each launch's command and the container it started.
      expect(
        engine.trace
          .filter((call) => operatorLaunch(call.args))
          .map(({ caller, commandId, containerId }) => ({ caller, commandId, containerId })),
      ).toEqual(
        launched.map(({ caller, commandId, containerId }) => ({ caller, commandId, containerId })),
      );
      const running = () => launched.filter((entry) => engine.running(entry.containerId));
      // A's kill signals its newest launcher, the re-execution, not B's, which started last.
      const own = commandLaunchers(running(), "operator-001");
      expect(own.map(({ caller }) => caller)).toEqual(["host-cli", "launcher"]);
      await engine.kill(own.at(-1)?.containerId ?? "", "SIGKILL");
      expect(launched.map(({ signals }) => signals)).toEqual([[], ["SIGKILL"], []]);
      // A's timeout kills what remains of it, newest first; B's keeps running.
      for (const launcher of commandLaunchers(running(), "operator-001").reverse())
        await engine.kill(launcher.containerId, "SIGKILL");
      expect(launched.map(({ signals }) => signals)).toEqual([["SIGKILL"], ["SIGKILL"], []]);
      expect(commandLaunchers(running(), "operator-001")).toEqual([]);
      expect(commandLaunchers(running(), "operator-002")).toEqual([launched[2]]);
      await engine.kill(launched[2]?.containerId ?? "", "SIGKILL");
      await Promise.all(runs);
      expect(engine.unsupported).toEqual([]);
    } finally {
      await engine.close();
    }
  });

  it("runs a contained process as its user and group, with that group and each added one once", () => {
    expect(containedIdentity({ uid: 1000, gid: 1000, groups: [999, 1000, 999] })).toEqual({
      uid: 1000,
      gid: 1000,
      groups: [1000, 999],
    });
  });

  it("masks the Docker socket with an inert stand-in of the host socket's group and never mounts the socket", () => {
    const temp = mkdtempSync(join(tmpdir(), "omx-crash-socket-"));
    try {
      const standIn = join(temp, "docker-socket-stand-in");
      const program = mountProgram(
        [
          { source: "/var/run/docker.sock", target: "/var/run/docker.sock", readOnly: false },
          { source: "/run/user/1000/docker.sock", target: "/var/run/docker.sock", readOnly: false },
          { source: temp, target: "/srv/openmapx", readOnly: false },
        ],
        temp,
      ).split("\n");
      // The group is the host socket's, read through a link before the stand-in covers it.
      const socket = program.indexOf(
        "[ -e '/var/run/docker.sock' ] || touch '/var/run/docker.sock'",
      );
      expect(socket).toBeGreaterThan(0);
      expect(program.slice(socket, socket + 6)).toEqual([
        "[ -e '/var/run/docker.sock' ] || touch '/var/run/docker.sock'",
        "socket_gid=$(stat -L -c %g '/var/run/docker.sock')",
        `: > '${standIn}'`,
        `chown 0:"$socket_gid" '${standIn}'`,
        `chmod 0640 '${standIn}'`,
        `mount --bind '${standIn}' '/var/run/docker.sock'`,
      ]);
      // Nothing else is mounted at the socket's path, whatever a container binds there.
      const mounts = program.filter((line) => line.startsWith("mount "));
      expect(mounts.filter((line) => line.includes("docker.sock"))).toEqual([
        `mount --bind '${standIn}' '/var/run/docker.sock'`,
      ]);
      expect(mounts).toContain(`mount --bind '${temp}' '/srv/openmapx'`);
      expect(program.some((line) => line.includes("/dev/null"))).toBe(false);
      // A directory holding the socket is mounted nowhere, and nothing over one.
      for (const [source, target] of [
        ["/var/run", "/host-run"],
        ["/run/", "/host-run"],
        ["/", "/host"],
        [temp, "/run"],
        [temp, "/var/run"],
      ] as const)
        expect(() => mountProgram([{ source, target, readOnly: false }], temp), source).toThrow(
          /Docker socket would be reachable/,
        );
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("gives a container the identity files its CLI finds its own id in, and only those", async () => {
    const temp = mkdtempSync(join(tmpdir(), "omx-crash-identity-"));
    try {
      const id = "e".repeat(64);
      const directory = join(temp, "containers", id);
      writeContainerIdentity(directory, id);
      expect(readFileSync(join(directory, "hostname"), "utf8")).toBe(`${id.slice(0, 12)}\n`);
      expect(() => writeContainerIdentity(join(temp, "elsewhere"), id)).toThrow();
      const program = mountProgram([], temp, directory).split("\n");
      const binds = program.filter((line) => line.startsWith("mount --bind"));
      expect(binds).toEqual([
        `mount --bind '${temp}/docker-socket-stand-in' '/var/run/docker.sock'`,
        `mount --bind '${directory}/hostname' '/etc/hostname'`,
        `mount --bind '${directory}/hosts' '/etc/hosts'`,
        `mount --bind '${directory}/resolv.conf' '/etc/resolv.conf'`,
      ]);
      // What was mounted there before (another container's files) is unmounted
      // first, and so is every inherited mount of another container's directory.
      const inheritedMounts = program.findIndex((line) =>
        line.includes("grep -E '/containers/[0-9a-f]{64}(/|$)'"),
      );
      expect(inheritedMounts).toBeGreaterThan(0);
      for (const [index, target] of ["/etc/hostname", "/etc/hosts", "/etc/resolv.conf"].entries()) {
        const unmount = program.indexOf(`while umount '${target}' 2>/dev/null; do :; done`);
        expect(unmount, target).toBeGreaterThan(inheritedMounts);
        expect(unmount, target).toBeLessThan(program.indexOf(binds[index + 1] as string));
      }
      // The CLI reads the mounts as a namespace with those binds lists them.
      const line = (n: number, file: string, target: string) =>
        `${n} 1 8:1 ${directory}/${file} ${target} rw,relatime - ext4 /dev/sda1 rw`;
      const mountinfo = [
        "1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
        line(2, "hostname", "/etc/hostname"),
        line(3, "hosts", "/etc/hosts"),
        line(4, "resolv.conf", "/etc/resolv.conf"),
      ].join("\n");
      expect(await ownContainerId({ mountinfo, inspectId: async (value) => value })).toBe(id);
      // An enclosing container's hostname left beneath would make it ambiguous.
      const enclosing = `${"f".repeat(64)}`;
      const inherited = `5 1 8:1 /var/lib/docker/containers/${enclosing}/hostname /etc/hostname rw - ext4 /dev/sda1 rw`;
      expect(
        await ownContainerId({
          mountinfo: `${inherited}\n${mountinfo}`,
          inspectId: async (value) => value,
        }),
      ).toBeNull();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe("crash-point evidence of a failed scenario", () => {
  it("keeps the logs, the Docker trace and the release update records, never a token or password", () => {
    const root = mkdtempSync(join(tmpdir(), "omx-crash-evidence-"));
    try {
      const host = join(root, "host");
      const files: Record<string, string> = {
        "work/api.log": "listening\n",
        "work/helper.log": "replacing api\n",
        "work/docker-trace.jsonl": "{}\n",
        "work/api.env": "BETTER_AUTH_SECRET=run-secret\n",
        "work/offline-hosts": "127.0.0.1 localhost\n",
        "work.unreadable": "permission denied\n",
        "state/ops-agent/release-updates/u1/update.json": "{}",
        "state/ops-agent/release-updates/u1/progress.json": "{}",
        "state/ops-agent/release-updates/plans/d1/attempt.json": "{}",
        "state/ops-agent/control/leases.json": "{}",
        "state/ops-agent/configuration/g1/env.json": '{"POSTGRES_PASSWORD":"run-secret"}',
        "state/ops-agent/release-updates.json": "{}",
      };
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(host, path)), { recursive: true });
        writeFileSync(join(host, path), content);
      }
      symlinkSync("g1", join(host, "state/ops-agent/configuration/current"));
      const target = join(root, "kept");
      copyKeptEvidence(host, target);
      const kept = readdirSync(target, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => relative(target, join(entry.parentPath, entry.name)))
        .sort();
      expect(kept).toEqual([
        "state/ops-agent/release-updates/plans/d1/attempt.json",
        "state/ops-agent/release-updates/u1/progress.json",
        "state/ops-agent/release-updates/u1/update.json",
        "work.unreadable",
        "work/api.log",
        "work/docker-trace.jsonl",
        "work/helper.log",
      ]);
      expect(keptEvidence("work/api.env")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
