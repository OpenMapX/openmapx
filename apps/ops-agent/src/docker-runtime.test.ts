import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type OpsOperation, opsFailureResultSchema } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import ts from "typescript";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { testExecution } from "./__fixtures__/execution";
import {
  createDockerRuntime as createRuntime,
  recoverInterruptedTrafficMaintenance,
  runContainedLogProcess,
  runContainedProcess,
  runContainedStreamingProcess,
} from "./docker-runtime";
import { dispatchOpsOperation, OpsExecutionFailure } from "./runtime";

const preparedRoots: string[] = [];
const preparedServices = new Map<string, services.LoadedService[]>();
function createDockerRuntime(options: Parameters<typeof createRuntime>[0]) {
  return createRuntime({
    ...options,
    loadServices:
      options.loadServices ?? (async () => preparedServices.get(options.stack.infraDir) ?? []),
  });
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of preparedRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  preparedServices.clear();
});
async function preparedStack(
  ids = ["motis", "postgis", "redis"],
  // Each dependency, `service_started` unless it ends in `:healthy`.
  dependsOn: Record<string, string[]> = {},
) {
  const root = mkdtempSync(join(tmpdir(), "omx-docker-prepared-")),
    infraDir = join(root, "infra/docker");
  preparedRoots.push(root);
  mkdirSync(infraDir, { mode: 0o755, recursive: true });
  const loaded: services.LoadedService[] = ids.map((id) => ({
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: {
        image: `example/${id}`,
        tag: "1",
        ...(dependsOn[id]
          ? {
              dependsOn: dependsOn[id].map((dependency) => {
                const [service = dependency, healthy] = dependency.split(":");
                return {
                  service,
                  condition: healthy ? ("service_healthy" as const) : ("service_started" as const),
                };
              }),
            }
          : {}),
      },
    },
    directory: join(root, "services", id),
    enabled: true,
    isBuiltIn: true,
  }));
  const generation = await services.commitConfigurationGeneration({
    infraDir,
    services: loaded,
    input: {
      domain: "fixture.invalid",
      selectedRoots: loaded.map((s) => s.manifest.id),
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
  });
  preparedServices.set(infraDir, loaded);
  return {
    revisionId: generation.revisionId,
    loaded,
    stack: {
      infraDir,
      composePath: services.currentConfigurationFile(infraDir, services.GENERATED_COMPOSE_FILE),
    },
  };
}

/** The unit adapter boundary returns Docker's config read from the real generated inputs. */
function readPreparedDockerConfig(
  stack: { composePath: string },
  file: string,
  args: readonly string[],
) {
  expect(file).toBe("docker");
  expect(args.slice(-3)).toEqual(["config", "--format", "json"]);
  const serviceDefinitions: Record<string, unknown> = {};
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== "-f") continue;
    const path = args[++index];
    assert.isDefined(path, "-f without a compose file");
    expect([stack.composePath].filter(existsSync).map((path) => realpathSync(path))).toContain(
      realpathSync(path),
    );
    const configuration = parseYaml(readFileSync(path, "utf8")) as {
      services: Record<string, unknown>;
    };
    Object.assign(serviceDefinitions, configuration.services);
  }
  expect(Object.keys(serviceDefinitions).length).toBeGreaterThan(0);
  return { stdout: JSON.stringify({ services: serviceDefinitions }), stderr: "" };
}

const ownedSnapshot = (serviceId = "redis") => ({
  serviceId,
  containerId: "a".repeat(64),
  state: "running" as const,
  configHash: null,
  provenance: {
    project: "openmapx",
    composeWorkingDirectory: "/trusted",
    composeConfigFiles: ["/trusted/compose.yml"],
    imageId: `sha256:${"b".repeat(64)}`,
  },
});
const ownedServices = {
  inspectOwnedServices: async () => ["redis", "motis", "postgis"].map(ownedSnapshot),
};
const context = (serviceId = "redis") => ({
  execution: testExecution(),
  signal: new AbortController().signal,
  emitLog: () => undefined,
  claim: {
    fingerprint: "f".repeat(64),
    operation: { kind: "docker.status" } as const,
    source: "registry" as const,
    capability: {
      revisionId: "registry-v1",
      values: { ownedService: JSON.stringify(ownedSnapshot(serviceId)) },
    },
  },
});

describe("removing a service this release cannot run", () => {
  const retired = {
    ...ownedSnapshot("old-svc"),
    containerId: "c".repeat(64),
  };
  const retiredContext = (snapshot?: typeof retired) => ({
    ...context(),
    claim: {
      ...context().claim,
      capability: {
        revisionId: "registry-v1",
        values: (snapshot ? { ownedService: JSON.stringify(snapshot) } : {}) as Record<
          string,
          string
        >,
      },
    },
  });
  const runtimeFor = (containers: (typeof retired)[], calls: string[][]) =>
    createDockerRuntime({
      stack: { infraDir: "/nonexistent", composePath: "/nonexistent/compose.yml" },
      fileExists: () => false,
      ownedServices: { inspectOwnedServices: async () => containers },
      retiredServiceIds: async () => new Set(["old-svc"]),
      execFile: async (_file, args) => {
        calls.push([...args]);
        return { stdout: args[1] === "inspect" ? "null\n" : "", stderr: "" };
      },
    });

  it("removes a retired service's own container by id, without compose", async () => {
    const calls: string[][] = [];
    await expect(
      dispatchOpsOperation(
        runtimeFor([retired], calls),
        { kind: "service.remove", serviceId: "old-svc" },
        retiredContext(retired),
      ),
    ).resolves.toEqual({ changed: true });
    expect(calls.slice(-2)).toEqual([
      ["container", "stop", "--time", "10", retired.containerId],
      ["rm", "-f", retired.containerId],
    ]);
    expect(calls.flat()).not.toContain("compose");
  });

  it("does nothing for a retired service without a container", async () => {
    const calls: string[][] = [];
    await expect(
      dispatchOpsOperation(
        runtimeFor([], calls),
        { kind: "service.remove", serviceId: "old-svc" },
        retiredContext(),
      ),
    ).resolves.toEqual({ changed: false });
    expect(calls).toEqual([]);
  });

  it("fails with a host instruction when the retired service's container cannot be verified", async () => {
    const calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: { infraDir: "/nonexistent", composePath: "/nonexistent/compose.yml" },
      fileExists: () => false,
      ownedServices: {
        inspectOwnedServices: async () => [],
        inspectInventory: async () => ({
          services: [],
          observedContainerIds: ["c".repeat(64)],
          unverifiedServiceIds: ["old-svc"],
        }),
      },
      retiredServiceIds: async () => new Set(["old-svc"]),
      execFile: async (_file, args) => {
        calls.push([...args]);
        return { stdout: "", stderr: "" };
      },
    });
    const failure = await dispatchOpsOperation(
      runtime,
      { kind: "service.remove", serviceId: "old-svc" },
      retiredContext(),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(OpsExecutionFailure);
    const { errorClass, failureResult } = failure as OpsExecutionFailure;
    expect(errorClass).toBe("runtime");
    expect(opsFailureResultSchema.parse(failureResult)).toEqual({
      diagnostics: {
        tail: [
          {
            stream: "stderr",
            message:
              'The container "openmapx-old-svc" of the retired service "old-svc" cannot be verified as one this installation created. Remove it on the host (docker rm -f openmapx-old-svc), then retry.',
          },
        ],
        truncated: false,
      },
    });
    expect(calls).toEqual([]);
  });

  it("refuses when the container changed since admission", async () => {
    const calls: string[][] = [];
    const replaced = { ...retired, containerId: "d".repeat(64) };
    await expect(
      dispatchOpsOperation(
        runtimeFor([replaced], calls),
        { kind: "service.remove", serviceId: "old-svc" },
        retiredContext(retired),
      ),
    ).rejects.toThrow("Owned service claim changed");
    await expect(
      dispatchOpsOperation(
        runtimeFor([replaced], calls),
        { kind: "service.remove", serviceId: "old-svc" },
        retiredContext(),
      ),
    ).rejects.toThrow("Owned service claim changed");
    expect(calls).toEqual([]);
  });
});

describe("fixed Docker runtime adapters", () => {
  it.each([false, true])(
    "ensures a community target and its dependencies before the first start (registry fails: %s)",
    async (fails) => {
      const prepared = await preparedStack(["motis", "postgis"], { motis: ["postgis:healthy"] });
      const calls: Array<{ args: readonly string[]; config?: string }> = [];
      const loaded = prepared.loaded.map((service) =>
        service.manifest.id === "motis"
          ? { ...service, extension: { id: "demo", approvedGrants: [] } }
          : service,
      );
      const runtime = createDockerRuntime({
        stack: prepared.stack,
        fileExists: existsSync,
        loadServices: async () => loaded,
        execFile: async (file, args, options) => {
          calls.push({ args, config: options.env?.DOCKER_CONFIG });
          if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
          if (args[1] === "inspect" && args.at(-1) === "example/motis:1")
            throw Error("No such image");
          if (args[1] === "pull" && fails)
            throw Object.assign(Error("Docker failed"), {
              stderr: "denied password=hidden-secret",
            });
          return { stdout: "[]\n", stderr: "" };
        },
      });
      const action = dispatchOpsOperation(
        runtime,
        {
          kind: "service.start",
          serviceId: "motis",
          expectedConfigurationRevisionId: prepared.revisionId,
        },
        context(),
      );
      if (fails)
        await expect(action).rejects.toMatchObject({
          errorClass: "runtime",
          failureResult: {
            diagnostics: {
              tail: [
                {
                  stream: "stderr",
                  message:
                    "The image example/motis:1 of demo could not be pulled without credentials. Community images must be publicly pullable. Docker reported: denied password=[redacted]",
                },
              ],
            },
          },
        });
      else await expect(action).resolves.toEqual({ changed: true });
      const images = calls.filter((call) => call.args[0] === "image");
      expect(images.map((call) => call.args)).toEqual([
        ["image", "inspect", "example/postgis:1"],
        ["image", "inspect", "example/motis:1"],
        ["image", "pull", "example/motis:1"],
      ]);
      expect(images.at(-1)?.config).toBe(
        `${prepared.stack.infraDir}/state/ops-agent/registry-anonymous`,
      );
      if (fails) expect(calls.some((call) => call.args.includes("up"))).toBe(false);
      else
        expect(calls.findIndex((call) => call.args.includes("up"))).toBeGreaterThan(
          calls.findIndex((call) => call.args[1] === "pull"),
        );
    },
  );
  it("refuses a service start before any Compose effect when its image cannot be pulled", async () => {
    const prepared = await preparedStack(["motis"]);
    const calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      loadServices: async () => prepared.loaded,
      execFile: async (file, args) => {
        calls.push([...args]);
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        throw Object.assign(new Error("Docker failed"), { stderr: "registry unavailable" });
      },
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        {
          kind: "service.start",
          serviceId: "motis",
          expectedConfigurationRevisionId: prepared.revisionId,
        },
        context(),
      ),
    ).rejects.toThrow();
    expect(calls.filter((args) => args.includes("up"))).toEqual([]);
    expect(calls.filter((args) => args[0] === "image")).toEqual([
      ["image", "inspect", "example/motis:1"],
      ["image", "pull", "example/motis:1"],
    ]);
  });
  it("starts a coordinator stack explicitly while preserving Data Manager and the executing agent", async () => {
    const prepared = await preparedStack(["motis", "postgis", "data-manager", "ops-agent"]),
      calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      execFile: async (_file, args) => {
        calls.push([...args]);
        return {
          stdout: JSON.stringify({
            services: {
              motis: { depends_on: { "data-manager": {} } },
              "data-manager": {},
              postgis: {},
              "ops-agent": {},
            },
          }),
          stderr: "",
        };
      },
    });
    await dispatchOpsOperation(
      runtime,
      { kind: "stack.start", expectedConfigurationRevisionId: prepared.revisionId },
      context(),
    );
    const starts = calls
      .filter((args) => args.includes("up"))
      .map((args) => args.slice(args.indexOf("up")));
    expect(starts).toEqual([
      ["up", "-d", "--no-recreate", "--no-deps", "motis", "postgis", "data-manager", "ops-agent"],
      ["up", "-d", "--no-deps", "motis"],
    ]);
    expect(starts.filter((args) => !args.includes("--no-recreate")).flat()).not.toContain(
      "data-manager",
    );
    expect(starts.filter((args) => !args.includes("--no-recreate")).flat()).not.toContain(
      "ops-agent",
    );
  });

  it("refuses a whole-stack start while a restore-instance run is open", async () => {
    const prepared = await preparedStack(["motis", "postgis"]),
      calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      execFile: async (file, args) => {
        calls.push([...args]);
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        return { stdout: "", stderr: "" };
      },
    });
    const open = {
      version: 1 as const,
      runId: "r1",
      backup: "b1",
      manifestSha256: "a".repeat(64),
      cliRelease: null,
      startedAt: "2026-12-02T09:00:00.000Z",
      steps: {},
      wrote: [],
      lease: null,
      completedAt: null,
    };
    services.writeRestoreInstanceState(prepared.stack.infraDir, open);
    const start = {
      kind: "stack.start",
      expectedConfigurationRevisionId: prepared.revisionId,
    } as const;
    await expect(dispatchOpsOperation(runtime, start, context())).rejects.toThrow(
      services.restoreInProgressMessage("b1"),
    );
    for (const kind of ["service.start", "service.recreate"] as const) {
      await expect(
        dispatchOpsOperation(
          runtime,
          { kind, serviceId: "motis", expectedConfigurationRevisionId: prepared.revisionId },
          context("motis"),
        ),
      ).rejects.toThrow(services.restoreInProgressMessage("b1"));
    }
    const restart = { kind: "service.restart", serviceId: "motis" } as const;
    await expect(dispatchOpsOperation(runtime, restart, context("motis"))).rejects.toThrow(
      services.restoreInProgressMessage("b1"),
    );
    expect(calls).toEqual([]);
    services.writeRestoreInstanceState(prepared.stack.infraDir, {
      ...open,
      completedAt: "2026-12-02T10:00:00.000Z",
    });
    await dispatchOpsOperation(runtime, start, context());
    expect(calls.some((args) => args.includes("up"))).toBe(true);
    await dispatchOpsOperation(runtime, restart, context("motis"));
    expect(calls.some((args) => args.includes("restart"))).toBe(true);
  });

  it("names only the frozen generated closure", async () => {
    const prepared = await preparedStack(["motis", "tiles", "web"]),
      calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      execFile: async (file, args, options) => {
        calls.push([...args]);
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        return { stdout: "", stderr: "" };
      },
    });
    await dispatchOpsOperation(
      runtime,
      { kind: "stack.start", expectedConfigurationRevisionId: prepared.revisionId },
      context(),
    );
    expect(calls.filter((args) => args.includes("up")).map((args) => args.slice(-6))).toEqual([
      ["up", "-d", "--no-deps", "motis", "tiles", "web"],
    ]);
  });

  it("replaces no service the agent never replaces in a whole-stack start", async () => {
    const ids = ["api", "motis", "ops-agent", "postgis", "redis", "web"];
    const prepared = await preparedStack(ids),
      calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      execFile: async (file, args) => {
        calls.push([...args]);
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        return { stdout: "", stderr: "" };
      },
    });
    await dispatchOpsOperation(
      runtime,
      { kind: "stack.start", expectedConfigurationRevisionId: prepared.revisionId },
      context(),
    );
    const starts = calls
      .filter((args) => args.includes("up"))
      .map((args) => args.slice(args.indexOf("up")));
    expect(starts).toHaveLength(2);
    expect(starts[0]?.slice(0, 4)).toEqual(["up", "-d", "--no-recreate", "--no-deps"]);
    expect([...(starts[0]?.slice(4) ?? [])].sort()).toEqual(ids);
    expect(starts[1]).toEqual(["up", "-d", "--no-deps", "motis", "web"]);
  });

  it("leaves services this release cannot run out of a whole-stack start", async () => {
    const prepared = await preparedStack(["motis", "old-svc", "postgis", "ops-agent"]),
      calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      retiredServiceIds: async () => new Set(["old-svc"]),
      execFile: async (file, args) => {
        calls.push([...args]);
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        return { stdout: "", stderr: "" };
      },
    });
    await dispatchOpsOperation(
      runtime,
      { kind: "stack.start", expectedConfigurationRevisionId: prepared.revisionId },
      context(),
    );
    const starts = calls
      .filter((args) => args.includes("up"))
      .map((args) => args.slice(args.indexOf("up")));
    expect(starts).toEqual([
      ["up", "-d", "--no-recreate", "--no-deps", "motis", "postgis", "ops-agent"],
      ["up", "-d", "--no-deps", "motis"],
    ]);
  });

  it.each([
    { kind: "stack.start", expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}` },
    {
      kind: "service.start",
      serviceId: "motis",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    },
    { kind: "service.stop", serviceId: "motis" },
    { kind: "service.restart", serviceId: "postgis" },
    {
      kind: "service.recreate",
      serviceId: "motis",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    },
    {
      kind: "service.recreateIsolated",
      serviceId: "motis",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    },
    { kind: "service.remove", serviceId: "postgis" },
  ] satisfies OpsOperation[])("allows the built-in shutdown grace for $kind", async (operation) => {
    const prepared = await preparedStack();
    const bound: OpsOperation =
      operation.kind === "stack.start"
        ? { kind: operation.kind, expectedConfigurationRevisionId: prepared.revisionId }
        : operation.kind === "service.start" ||
            operation.kind === "service.recreate" ||
            operation.kind === "service.recreateIsolated"
          ? {
              kind: operation.kind,
              serviceId: operation.serviceId,
              expectedConfigurationRevisionId: prepared.revisionId,
            }
          : operation;
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: () => false,
      ownedServices,
      execFile: async (file, args, options) => {
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        expect(options.timeout).toBe(600_000);
        expect(options.signal.aborted).toBe(false);
        return { stdout: "", stderr: "" };
      },
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        bound,
        context("serviceId" in operation ? operation.serviceId : "redis"),
      ),
    ).resolves.toEqual({
      changed: true,
    });
  });

  it.each([
    [{ kind: "docker.status" }, 5_000],
    [{ kind: "stack.status" }, 120_000],
    [{ kind: "service.logs", serviceId: "postgis", tail: 10 }, 120_000],
    [{ kind: "service.restart", serviceId: "postgis" }, 600_000],
  ] satisfies [OpsOperation, number][])(
    "preserves the execution budget for %j",
    async (operation, timeout) => {
      const runtime = createDockerRuntime({
        stack: {
          infraDir: "/trusted",
          composePath: "/trusted/compose.yml",
        },
        fileExists: () => false,
        ownedServices,
        execFile: async (_file, _args, options) => {
          expect(options.timeout).toBe(timeout);
          return { stdout: "", stderr: "" };
        },
      });
      await dispatchOpsOperation(
        runtime,
        operation,
        context("serviceId" in operation ? operation.serviceId : "redis"),
      );
    },
  );

  it("maps lifecycle effects to fixed Compose argv without accepting caller argv or paths", async () => {
    const prepared = await preparedStack();
    writeFileSync(join(prepared.stack.infraDir, ".env"), "", { mode: 0o644 });
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: () => true,
      execFile: async (file, args, options) => {
        calls.push({ file, args });
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        return { stdout: "ok\n", stderr: "" };
      },
    });

    await dispatchOpsOperation(
      runtime,
      {
        kind: "service.recreate",
        serviceId: "motis",
        expectedConfigurationRevisionId: prepared.revisionId,
      },
      context(),
    );
    await dispatchOpsOperation(
      runtime,
      {
        kind: "service.recreateIsolated",
        serviceId: "motis",
        expectedConfigurationRevisionId: prepared.revisionId,
      },
      context(),
    );
    const stack = services.stackComposeArgs(prepared.stack, () => true);
    // MOTIS has no dependencies here, so nothing is started before it.
    expect(calls.filter((call) => call.args.includes("up"))).toEqual([
      { file: "docker", args: [...stack, "up", "-d", "--force-recreate", "--no-deps", "motis"] },
      { file: "docker", args: [...stack, "up", "-d", "--force-recreate", "--no-deps", "motis"] },
    ]);
    expect(calls.filter((call) => call.args.includes("config"))).toEqual([
      { file: "docker", args: [...stack, "config", "--format", "json"] },
    ]);
  });

  const creationKinds = ["service.start", "service.recreate", "service.recreateIsolated"] as const;
  /** The services an `up` argv names, without its flags and their values. */
  const namedServices = (up: readonly string[]) =>
    up
      .slice(1)
      .filter((arg, index, args) => !arg.startsWith("-") && args[index - 1] !== "--wait-timeout");
  type ModelContainer = { running: boolean; diverged: boolean };
  /**
   * Runs one per-service operation against a model of Compose's `up`, and
   * returns the `up` argv from `up` on and what happened to each container.
   * The model acts on the named services, plus their dependencies unless
   * `--no-deps`. `--no-recreate` keeps every existing container,
   * `--force-recreate` replaces the named ones, and otherwise a container is
   * replaced when its configuration diverged.
   */
  async function serviceUps(
    operation: (typeof creationKinds)[number],
    serviceId: string,
    containers: Record<string, ModelContainer> = {},
  ) {
    const prepared = await preparedStack(
        ["data-manager", "motis", "ops-agent", "photon", "postgis", "tiles", "web"],
        {
          motis: ["postgis:healthy"],
          "data-manager": ["ops-agent:healthy", "postgis:healthy"],
          tiles: ["motis"],
          web: ["postgis:healthy", "tiles"],
        },
      ),
      configArgs = [
        ...services.stackComposeArgs(prepared.stack, existsSync),
        "config",
        "--format",
        "json",
      ],
      configuration = JSON.parse(
        readPreparedDockerConfig(prepared.stack, "docker", configArgs).stdout,
      ) as unknown,
      ups: string[][] = [],
      events: string[] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      execFile: async (file, args) => {
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        if (args[0] === "image") return { stdout: "[]\n", stderr: "" };
        const up = args.slice(args.indexOf("up"));
        ups.push(up);
        const named = namedServices(up);
        const acted = up.includes("--no-deps")
          ? named
          : services.composeCreationDependencyIds(configuration, named);
        for (const id of acted) {
          const current = containers[id];
          const replaced =
            !up.includes("--no-recreate") &&
            (current?.diverged || (up.includes("--force-recreate") && named.includes(id)));
          if (current && !replaced) {
            if (!current.running) events.push(`start existing ${id}`);
            current.running = true;
          } else {
            events.push(`${current ? "replace" : "create"} ${id}`);
            containers[id] = { running: true, diverged: false };
          }
        }
        return { stdout: "", stderr: "" };
      },
    });
    await dispatchOpsOperation(
      runtime,
      { kind: operation, serviceId, expectedConfigurationRevisionId: prepared.revisionId },
      context(serviceId),
    );
    return { ups, events };
  }

  // Half of the ten-minute command budget, in whole seconds.
  const waitHealthy = ["--wait", "--wait-timeout", "300"];

  it("starts only the dependencies of one service before starting it alone", async () => {
    expect((await serviceUps("service.start", "motis")).ups).toEqual([
      ["up", "-d", ...waitHealthy, "--no-recreate", "postgis"],
      ["up", "-d", "--no-deps", "motis"],
    ]);
    expect((await serviceUps("service.recreate", "motis")).ups).toEqual([
      ["up", "-d", ...waitHealthy, "--no-recreate", "postgis"],
      ["up", "-d", "--force-recreate", "--no-deps", "motis"],
    ]);
    expect((await serviceUps("service.start", "photon")).ups).toEqual([
      ["up", "-d", "--no-deps", "photon"],
    ]);
  });

  it("starts a dependency the target needs only started without waiting for it", async () => {
    // A one-shot or an unhealthy dependency is enough here, as it is for Compose.
    expect((await serviceUps("service.start", "tiles")).ups).toEqual([
      ["up", "-d", "--no-recreate", "motis"],
      ["up", "-d", "--no-deps", "tiles"],
    ]);
  });

  it("waits only for the dependencies the target needs healthy", async () => {
    expect((await serviceUps("service.recreate", "web")).ups).toEqual([
      ["up", "-d", ...waitHealthy, "--no-recreate", "postgis"],
      ["up", "-d", "--no-recreate", "tiles"],
      ["up", "-d", "--force-recreate", "--no-deps", "web"],
    ]);
  });

  it("bounds the wait by what remains of the operation's deadline", async () => {
    const prepared = await preparedStack(["motis", "postgis"], { motis: ["postgis:healthy"] }),
      calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      execFile: async (file, args) => {
        calls.push([...args]);
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        return { stdout: "", stderr: "" };
      },
    });
    await dispatchOpsOperation(
      runtime,
      {
        kind: "service.start",
        serviceId: "motis",
        expectedConfigurationRevisionId: prepared.revisionId,
      },
      {
        ...context("motis"),
        execution: { ...testExecution(), deadlineAt: Date.now() + 120_000 },
      },
    );
    const wait = calls.find((args) => args.includes("--wait")) ?? [];
    const seconds = Number(wait[wait.indexOf("--wait-timeout") + 1]);
    expect(seconds).toBeGreaterThan(50);
    expect(seconds).toBeLessThanOrEqual(60);
  });

  it("reports which dependencies failed to become healthy in time", async () => {
    const prepared = await preparedStack(["motis", "postgis"], { motis: ["postgis:healthy"] }),
      logs: string[] = [],
      calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: existsSync,
      ownedServices,
      execFile: async (file, args) => {
        calls.push([...args]);
        if (args.includes("config")) return readPreparedDockerConfig(prepared.stack, file, args);
        if (args.includes("--wait")) throw new Error("Contained process failed");
        return { stdout: "", stderr: "" };
      },
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        {
          kind: "service.recreate",
          serviceId: "motis",
          expectedConfigurationRevisionId: prepared.revisionId,
        },
        { ...context("motis"), emitLog: (_stream, message) => logs.push(message) },
      ),
    ).rejects.toThrow("Contained process failed");
    expect(logs).toEqual([
      "The dependencies postgis did not start or become healthy within 300 seconds; motis was not replaced",
    ]);
    expect(calls.some((args) => args.includes("--force-recreate"))).toBe(false);
  });

  it("starts Data Manager and its dependencies without replacing any of them", async () => {
    expect((await serviceUps("service.start", "data-manager")).ups).toEqual([
      ["up", "-d", ...waitHealthy, "--no-recreate", "ops-agent", "postgis"],
      ["up", "-d", "--no-recreate", "--no-deps", "data-manager"],
    ]);
  });

  it("recreates Data Manager without replacing its dependencies, the agent among them", async () => {
    const { ups, events } = await serviceUps("service.recreate", "data-manager", {
      "data-manager": { running: true, diverged: true },
      "ops-agent": { running: true, diverged: true },
      postgis: { running: true, diverged: true },
    });
    expect(ups).toEqual([
      ["up", "-d", ...waitHealthy, "--no-recreate", "ops-agent", "postgis"],
      ["up", "-d", "--force-recreate", "--no-deps", "data-manager"],
    ]);
    expect(events).toEqual(["replace data-manager"]);
    expect((await serviceUps("service.recreateIsolated", "data-manager")).ups).toEqual([
      ["up", "-d", "--force-recreate", "--no-deps", "data-manager"],
    ]);
  });

  it.each(["service.start", "service.recreate"] as const)(
    "never runs the old container of a stopped, diverged target for %s",
    async (kind) => {
      const { events } = await serviceUps(kind, "motis", {
        motis: { running: false, diverged: true },
        postgis: { running: false, diverged: true },
      });
      expect(events).toEqual(["start existing postgis", "replace motis"]);
    },
  );

  it.each(["service.start", "service.recreate"] as const)(
    "creates a missing target once, after its dependencies, for %s",
    async (kind) => {
      const { events } = await serviceUps(kind, "motis", {
        postgis: { running: true, diverged: true },
      });
      expect(events).toEqual(["create motis"]);
    },
  );

  describe.each(creationKinds)("%s", (kind) => {
    it.each(["motis", "tiles", "web", "photon", "data-manager"])(
      "can replace no service but %s",
      async (serviceId) => {
        const { ups } = await serviceUps(kind, serviceId);
        expect(ups.length).toBeGreaterThan(0);
        for (const args of ups) {
          const named = namedServices(args);
          // Only a command that excludes the dependencies names the target;
          // one that may reach them forbids every replacement.
          if (named.includes(serviceId)) {
            expect(args, args.join(" ")).toContain("--no-deps");
            expect(named).toEqual([serviceId]);
          } else {
            expect(args, args.join(" ")).toContain("--no-recreate");
            expect(args, args.join(" ")).not.toContain("--force-recreate");
          }
        }
      },
    );

    it.each(["ops-agent", "api", "traefik", "postgis", "redis"])(
      "refuses %s as its target before any Docker effect",
      async (serviceId) => {
        const calls: string[][] = [];
        const runtime = createDockerRuntime({
          stack: { infraDir: "/nonexistent", composePath: "/nonexistent/compose.yml" },
          fileExists: () => false,
          ownedServices,
          execFile: async (_file, args) => {
            calls.push([...args]);
            return { stdout: "", stderr: "" };
          },
        });
        await expect(
          dispatchOpsOperation(
            runtime,
            { kind, serviceId, expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}` },
            context(serviceId),
          ),
        ).rejects.toThrow("Service action denied");
        expect(calls).toEqual([]);
      },
    );
  });

  it("sends every Compose up of the agent with --no-deps or --no-recreate as a fixed argument", () => {
    const sourceDir = fileURLToPath(new URL(".", import.meta.url));
    const files = readdirSync(sourceDir, { recursive: true, encoding: "utf8" })
      .filter(
        (path) =>
          path.endsWith(".ts") &&
          !path.endsWith(".test.ts") &&
          !path.split(/[\\/]/).some((part) => part === "__fixtures__" || part === "test-fixtures"),
      )
      // The CLI modules the agent runs as its child for service updates and
      // data workflows.
      .concat(
        ["service-lifecycle.ts", "coordinator-ready.ts"].map((name) =>
          join("..", "..", "..", "packages", "cli", "src", "lib", name),
        ),
      );
    const ups: { at: string; flags: string[] }[] = [];
    for (const path of files) {
      const source = ts.createSourceFile(
        path,
        readFileSync(join(sourceDir, path), "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const visit = (node: ts.Node) => {
        if (ts.isArrayLiteralExpression(node)) {
          // Only the array's own literals count: a flag inside a nested or
          // conditional spread may be left out at run time.
          const literals = node.elements.flatMap((element) =>
            ts.isStringLiteral(element) ? [element.text] : [],
          );
          if (literals.includes("up"))
            ups.push({
              at: `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
              flags: literals,
            });
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    for (const file of ["docker-runtime.ts:", "service-lifecycle.ts:", "coordinator-ready.ts:"])
      expect(ups.some((up) => up.at.includes(file))).toBe(true);
    for (const { at, flags } of ups) {
      expect(flags.includes("--no-deps") || flags.includes("--no-recreate"), at).toBe(true);
      if (flags.includes("--force-recreate")) expect(flags, at).toContain("--no-deps");
    }
  });

  it("uses fixed container identities for MOTIS effects", async () => {
    const prepared = await preparedStack(["motis", "motis-staging"]);
    const calls: string[][] = [];
    let listings = 0;
    const runtime = createDockerRuntime({
      stack: prepared.stack,
      fileExists: () => false,
      ownedServices,
      execFile: async (_file, args) => {
        calls.push([...args]);
        return {
          stdout:
            args[0] === "container"
              ? `openmapx-motis\t${++listings === 1 ? "running" : "exited"}\n`
              : "",
          stderr: "",
        };
      },
    });
    await dispatchOpsOperation(runtime, { kind: "motis.staging.restart" }, context());
    await dispatchOpsOperation(runtime, { kind: "motis.primary.stop" }, context());
    await dispatchOpsOperation(runtime, { kind: "motis.primary.restart" }, context());
    expect(calls.at(-1)?.slice(-5)).toEqual(["up", "-d", "--force-recreate", "--no-deps", "motis"]);
    expect(calls[0]).toEqual(["image", "inspect", "example/motis-staging:1"]);
    expect(calls[1]?.slice(-5)).toEqual([
      "up",
      "-d",
      "--force-recreate",
      "--no-deps",
      "motis-staging",
    ]);
    expect(calls.slice(2, -2)).toEqual([
      [
        "container",
        "ls",
        "-a",
        "--filter",
        "name=^/openmapx-motis$",
        "--format",
        "{{.Names}}\t{{.State}}",
      ],
      ["stop", "openmapx-motis"],
      [
        "container",
        "ls",
        "-a",
        "--filter",
        "name=^/openmapx-motis$",
        "--format",
        "{{.Names}}\t{{.State}}",
      ],
    ]);
  });

  describe.each([
    ["motis.primary.stop", "openmapx-motis"],
    ["motis.staging.stop", "openmapx-motis-staging"],
  ] as const)("%s confirmed stop", (kind, name) => {
    const listing = [
      "container",
      "ls",
      "-a",
      "--filter",
      `name=^/${name}$`,
      "--format",
      "{{.Names}}\t{{.State}}",
    ];
    const runtimeWith = (
      execFile: NonNullable<Parameters<typeof createDockerRuntime>[0]["execFile"]>,
    ) =>
      createDockerRuntime({
        stack: {
          infraDir: "/trusted",
          composePath: "/trusted/compose.yml",
        },
        fileExists: () => false,
        ownedServices,
        execFile,
      });

    it("confirms a running container has stopped with a bounded post-stop listing", async () => {
      const ctx = context();
      const calls: string[][] = [];
      let listings = 0;
      const runtime = runtimeWith(async (file, args, options) => {
        expect(file).toBe("docker");
        expect(options.signal).toBe(ctx.signal);
        expect(options.timeout).toBeGreaterThan(0);
        expect(options.timeout).toBeLessThanOrEqual(120_000);
        expect(options.maxBuffer).toBeLessThanOrEqual(1024 * 1024);
        calls.push([...args]);
        return {
          stdout:
            args[0] === "container" ? `${name}\t${++listings === 1 ? "running" : "exited"}\n` : "",
          stderr: "",
        };
      });
      await expect(dispatchOpsOperation(runtime, { kind }, ctx)).resolves.toEqual({
        changed: true,
        state: "stopped",
      });
      expect(calls).toEqual([listing, ["stop", name], listing]);
    });

    it.each(["created", "exited", "dead"])(
      "accepts an already %s container without invoking stop",
      async (state) => {
        const calls: string[][] = [];
        const runtime = runtimeWith(async (_file, args) => {
          calls.push([...args]);
          return { stdout: `${name}\t${state}\n`, stderr: "" };
        });
        await expect(dispatchOpsOperation(runtime, { kind }, context())).resolves.toEqual({
          changed: false,
          state: "stopped",
        });
        expect(calls).toEqual([listing]);
      },
    );

    it("proves absence through a successful exact-name listing", async () => {
      const calls: string[][] = [];
      const runtime = runtimeWith(async (_file, args) => {
        calls.push([...args]);
        return { stdout: "", stderr: "" };
      });
      await expect(dispatchOpsOperation(runtime, { kind }, context())).resolves.toEqual({
        changed: false,
        state: "absent",
      });
      expect(calls).toEqual([listing]);
    });

    it.each([
      `${name}-other\texited\n`,
      `${name}\texited\n${name}\texited\n`,
      `${name}\tpaused\n`,
      `${name}\trestarting\n`,
      `${name}\tremoving\n`,
      `${name}\tunknown\n`,
      `${name}\n`,
    ])("rejects ambiguous or unsafe listing %j before stop", async (stdout) => {
      const calls: string[][] = [];
      const runtime = runtimeWith(async (_file, args) => {
        calls.push([...args]);
        return { stdout, stderr: "" };
      });
      await expect(dispatchOpsOperation(runtime, { kind }, context())).rejects.toThrow();
      expect(calls).toEqual([listing]);
    });

    it.each(["timed out", "permission denied", "daemon unreachable"])(
      "does not classify %s as absence",
      async (message) => {
        const runtime = runtimeWith(async () => {
          throw new Error(message);
        });
        await expect(dispatchOpsOperation(runtime, { kind }, context())).rejects.toThrow(message);
      },
    );

    it.each(["running", "paused", "restarting", "removing"])(
      "rejects a still %s container after stop exits successfully",
      async (state) => {
        let listings = 0;
        const runtime = runtimeWith(async (_file, args) => ({
          stdout:
            args[0] === "container" ? `${name}\t${++listings === 1 ? "running" : state}\n` : "",
          stderr: "",
        }));
        await expect(dispatchOpsOperation(runtime, { kind }, context())).rejects.toThrow();
        expect(listings).toBe(2);
      },
    );

    it("retains uncertainty when post-stop inspection fails", async () => {
      let listings = 0;
      const runtime = runtimeWith(async (_file, args) => {
        if (args[0] === "container" && ++listings === 2) throw new Error("confirmation timed out");
        return { stdout: args[0] === "container" ? `${name}\trunning\n` : "", stderr: "" };
      });
      await expect(dispatchOpsOperation(runtime, { kind }, context())).rejects.toThrow(
        "confirmation timed out",
      );
    });

    it("waits for slow stop completion before checking state", async () => {
      let releaseStop!: () => void;
      const stop = new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
      let listings = 0;
      const runtime = runtimeWith(async (_file, args) => {
        if (args[0] === "stop") await stop;
        return {
          stdout:
            args[0] === "container" ? `${name}\t${++listings === 1 ? "running" : "exited"}\n` : "",
          stderr: "",
        };
      });
      const result = dispatchOpsOperation(runtime, { kind }, context());
      await vi.waitFor(() => expect(listings).toBe(1));
      releaseStop();
      await expect(result).resolves.toEqual({ changed: true, state: "stopped" });
      expect(listings).toBe(2);
    });
  });

  it("owns the capacity path and refuses feed-proxy effects without an original transit claim", async () => {
    const calls: string[][] = [];
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async (_file, args) => {
        calls.push([...args]);
        return {
          stdout:
            "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
            "/dev/vdb 100000 20000 80000 20% /var/lib/postgresql",
          stderr: "",
        };
      },
    });

    await expect(
      dispatchOpsOperation(runtime, { kind: "postgis.capacity.inspect" }, context()),
    ).resolves.toEqual({ availableBytes: 81_920_000 });
    await expect(
      dispatchOpsOperation(
        runtime,
        { kind: "feedProxy.validateAndReload", candidateId: "feedproxy-1" },
        context(),
      ),
    ).rejects.toThrow("Original owned transit resource claim required");

    // Capacity owns its fixed path. A bare candidate ID cannot authorize proxy effects;
    // actual owned-candidate positives live in data-transit-resource-source.test.ts.
    expect(calls).toEqual([["exec", "openmapx-postgis", "df", "-Pk", "/var/lib/postgresql"]]);
  });

  describe("Valhalla traffic effects", () => {
    const CHOWN_ID = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
    const runtimeWith = (
      execFile: (
        file: string,
        args: readonly string[],
        options: { timeout: number },
      ) => Promise<unknown>,
    ) =>
      createDockerRuntime({
        stack: {
          infraDir: "/trusted",
          composePath: "/trusted/compose.yml",
        },
        fileExists: () => false,
        ownedServices,
        execFile: execFile as never,
      });

    it("runs graph maintenance behind a durable fence while Valhalla is stopped", async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), "valhalla-maintenance-"));
      const calls: string[][] = [];
      const generation = "a".repeat(64);
      try {
        const runtime = createDockerRuntime({
          stack: {
            infraDir: "/trusted",
            composePath: "/trusted/compose.yml",
          },
          fileExists: () => false,
          ownedServices,
          trafficDataRoot: dataRoot,
          execFile: async (_file, args) => {
            // Valhalla runs here; maintenance proceeds.
            if (args[0] === "ps") return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
            calls.push([...args]);
            if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
              return { stdout: "false\n", stderr: "" };
            }
            if (args[0] === "inspect" && args.includes("{{.Image}}")) {
              return { stdout: `sha256:${"c".repeat(64)}\n`, stderr: "" };
            }
            if (args[0] === "inspect" && args.includes("{{.State.Health.Status}}")) {
              return { stdout: "healthy\n", stderr: "" };
            }
            if (args[0] === "run") {
              return { stdout: `OPENMAPX_GRAPH_GENERATION=${generation}\n`, stderr: "" };
            }
            return { stdout: "", stderr: "" };
          },
        });

        await expect(
          dispatchOpsOperation(
            runtime,
            {
              kind: "valhalla.traffic.maintain",
              plan: "apply-predicted-and-rebuild",
              preparedGeneration: "11111111-1111-4111-8111-111111111111",
            },
            context(),
          ),
        ).resolves.toEqual({
          changed: true,
          graphGeneration: generation,
          extractGeneration: generation,
          waysToEdgesGeneration: generation,
        });

        expect(calls.map((call) => call[0])).toEqual([
          "stop",
          "inspect",
          "inspect",
          "image",
          "run",
          "start",
          "inspect",
        ]);
        expect(calls[3]).toEqual(["image", "inspect", `sha256:${"c".repeat(64)}`]);
        expect(calls[4]?.slice(0, 2)).toEqual(["run", "--pull=never"]);
        expect(calls[4]).toEqual(
          expect.arrayContaining([
            "--volumes-from",
            "openmapx-valhalla",
            `sha256:${"c".repeat(64)}`,
          ]),
        );
        expect(calls[4]?.join(" ")).toContain(
          "valhalla_add_predicted_traffic -c /custom_files/valhalla.json /custom_files/predicted-csv/11111111-1111-4111-8111-111111111111",
        );
        expect(calls[4]?.join(" ")).toContain("valhalla_build_extract");
        expect(calls[4]?.join(" ")).toContain("valhalla_ways_to_edges");
        expect(existsSync(join(dataRoot, "valhalla", "osm-pbf", ".traffic-maintenance.json"))).toBe(
          false,
        );
        expect(
          JSON.parse(
            readFileSync(join(dataRoot, "valhalla", "osm-pbf", "traffic-generations.json"), "utf8"),
          ),
        ).toMatchObject({
          schemaVersion: 1,
          graphGeneration: generation,
          extractGeneration: generation,
          waysToEdgesGeneration: generation,
        });
      } finally {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    });

    it.each(["descriptor", "path"] as const)(
      "never follows a symlink data-manager planted beside the generations manifest (%s)",
      async (mode) => {
        if (mode === "descriptor" && process.platform !== "linux") return;
        const root = mkdtempSync(join(tmpdir(), "valhalla-maintenance-planted-"));
        const dataRoot = join(root, "data");
        const shared = join(dataRoot, "valhalla", "osm-pbf");
        mkdirSync(shared, { mode: 0o755, recursive: true });
        const sentinel = join(root, "sentinel");
        writeFileSync(sentinel, "untouched", { mode: 0o644 });
        // The temporary name the agent used to write, and the manifest itself.
        symlinkSync(sentinel, join(shared, `traffic-generations.json.${"f".repeat(64)}.tmp`));
        symlinkSync(sentinel, join(shared, "traffic-generations.json"));
        const generation = "a".repeat(64);
        try {
          const runtime = createDockerRuntime({
            stack: {
              infraDir: "/trusted",
              composePath: "/trusted/compose.yml",
            },
            fileExists: () => false,
            trafficDataRoot: dataRoot,
            descriptorAnchorRoot: mode === "descriptor" ? "/proc/self/fd" : null,
            execFile: async (_file, args) => {
              // Valhalla runs here; maintenance proceeds.
              if (args[0] === "ps") return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
              if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
                return { stdout: "false\n", stderr: "" };
              }
              if (args[0] === "inspect" && args.includes("{{.Image}}")) {
                return { stdout: `sha256:${"c".repeat(64)}\n`, stderr: "" };
              }
              if (args[0] === "inspect" && args.includes("{{.State.Health.Status}}")) {
                return { stdout: "healthy\n", stderr: "" };
              }
              if (args[0] === "run") {
                return { stdout: `OPENMAPX_GRAPH_GENERATION=${generation}\n`, stderr: "" };
              }
              return { stdout: "", stderr: "" };
            },
          });
          await expect(
            dispatchOpsOperation(
              runtime,
              { kind: "valhalla.traffic.maintain", plan: "rebuild-extract" },
              context(),
            ),
          ).resolves.toMatchObject({ changed: true, graphGeneration: generation });
          expect(readFileSync(sentinel, "utf8")).toBe("untouched");
          expect(lstatSync(join(shared, "traffic-generations.json")).isFile()).toBe(true);
          expect(
            JSON.parse(readFileSync(join(shared, "traffic-generations.json"), "utf8")),
          ).toMatchObject({ graphGeneration: generation });
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it("refuses to maintain through a data directory replaced by a symlink", async () => {
      const root = mkdtempSync(join(tmpdir(), "valhalla-maintenance-swapped-"));
      const dataRoot = join(root, "data");
      const outside = join(root, "outside");
      mkdirSync(join(outside, "osm-pbf"), { mode: 0o755, recursive: true });
      mkdirSync(dataRoot, { mode: 0o755 });
      symlinkSync(outside, join(dataRoot, "valhalla"));
      try {
        const runtime = createDockerRuntime({
          stack: {
            infraDir: "/trusted",
            composePath: "/trusted/compose.yml",
          },
          fileExists: () => false,
          trafficDataRoot: dataRoot,
          execFile: async (_file, args) =>
            args[0] === "ps"
              ? { stdout: `${"f".repeat(64)}\n`, stderr: "" }
              : args[0] === "inspect" && args.includes("{{.State.Running}}")
                ? { stdout: "false\n", stderr: "" }
                : { stdout: "", stderr: "" },
        });
        await expect(
          dispatchOpsOperation(
            runtime,
            { kind: "valhalla.traffic.maintain", plan: "rebuild-extract" },
            context(),
          ),
        ).rejects.toThrow();
        expect(readdirSync(join(outside, "osm-pbf"))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("touches nothing and completes when no Valhalla container exists", async () => {
      const root = mkdtempSync(join(tmpdir(), "valhalla-maintenance-absent-"));
      const dataRoot = join(root, "data");
      mkdirSync(join(dataRoot, "valhalla", "osm-pbf"), { mode: 0o755, recursive: true });
      const calls: string[][] = [];
      try {
        const runtime = createDockerRuntime({
          stack: {
            infraDir: "/trusted",
            composePath: "/trusted/compose.yml",
          },
          fileExists: () => false,
          trafficDataRoot: dataRoot,
          execFile: async (_file, args) => {
            calls.push([...args]);
            // `docker ps --filter name=…` lists nothing: the host runs no Valhalla.
            return { stdout: "", stderr: "" };
          },
        });
        await expect(
          dispatchOpsOperation(
            runtime,
            { kind: "valhalla.traffic.maintain", plan: "rebuild-extract" },
            context(),
          ),
        ).resolves.toEqual({ changed: false, skipped: "valhalla_absent" });
        // Only the read-only listing ran: no stop, no fence, no tool container.
        expect(calls).toEqual([
          ["ps", "--all", "--quiet", "--no-trunc", "--filter", "name=^/openmapx-valhalla$"],
        ]);
        expect(readdirSync(join(dataRoot, "valhalla", "osm-pbf"))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("leaves serving stopped and the durable fence present when maintenance fails", async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), "valhalla-maintenance-fail-"));
      const calls: string[][] = [];
      try {
        const runtime = createDockerRuntime({
          stack: {
            infraDir: "/trusted",
            composePath: "/trusted/compose.yml",
          },
          fileExists: () => false,
          ownedServices,
          trafficDataRoot: dataRoot,
          execFile: async (_file, args) => {
            // Valhalla runs here; maintenance proceeds.
            if (args[0] === "ps") return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
            calls.push([...args]);
            if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
              return { stdout: "false\n", stderr: "" };
            }
            if (args[0] === "inspect" && args.includes("{{.Image}}")) {
              return { stdout: `sha256:${"d".repeat(64)}\n`, stderr: "" };
            }
            if (args[0] === "run") throw new Error("build failed");
            return { stdout: "", stderr: "" };
          },
        });

        await expect(
          dispatchOpsOperation(
            runtime,
            { kind: "valhalla.traffic.maintain", plan: "rebuild-extract" },
            context(),
          ),
        ).rejects.toThrow();

        expect(calls.some((call) => call[0] === "start")).toBe(false);
        expect(calls.some((call) => call[0] === "rm" && call[1] === "-f")).toBe(true);
        expect(calls.at(-1)).toEqual([
          "inspect",
          "--format",
          "{{.State.Running}}",
          "openmapx-valhalla",
        ]);
        expect(existsSync(join(dataRoot, "valhalla", "osm-pbf", ".traffic-maintenance.json"))).toBe(
          true,
        );
      } finally {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    });

    it("fails closed when compensation cannot prove the maintenance worker stopped", async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), "valhalla-maintenance-worker-fail-"));
      const maintenanceContainer = `openmapx-valhalla-maint-${"f".repeat(16)}`;
      try {
        const runtime = createDockerRuntime({
          stack: {
            infraDir: "/trusted",
            composePath: "/trusted/compose.yml",
          },
          fileExists: () => false,
          ownedServices,
          trafficDataRoot: dataRoot,
          execFile: async (_file, args) => {
            // Valhalla runs here; maintenance proceeds.
            if (args[0] === "ps") return { stdout: `${"f".repeat(64)}\n`, stderr: "" };
            if (args[0] === "inspect" && args.includes("{{.State.Running}}")) {
              return { stdout: "false\n", stderr: "" };
            }
            if (args[0] === "inspect" && args.includes("{{.Image}}")) {
              return { stdout: `sha256:${"d".repeat(64)}\n`, stderr: "" };
            }
            if (args[0] === "run") throw new Error("build failed");
            if (args[0] === "rm") throw new Error("docker daemon unavailable");
            if (args[0] === "ps") {
              return { stdout: `${maintenanceContainer}\n`, stderr: "" };
            }
            return { stdout: "", stderr: "" };
          },
        });

        await expect(
          dispatchOpsOperation(
            runtime,
            { kind: "valhalla.traffic.maintain", plan: "rebuild-extract" },
            context(),
          ),
        ).rejects.toThrow("maintenance worker could not be terminated");
        expect(existsSync(join(dataRoot, "valhalla", "osm-pbf", ".traffic-maintenance.json"))).toBe(
          true,
        );
      } finally {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    });

    it("fences Valhalla serving when traffic cannot be cleared", async () => {
      const calls: string[][] = [];
      const runtime = runtimeWith(async (_file, args) => {
        calls.push([...args]);
        return { stdout: args[0] === "inspect" ? "false\n" : "", stderr: "" };
      });
      await expect(
        dispatchOpsOperation(runtime, { kind: "valhalla.traffic.disable" }, context()),
      ).resolves.toEqual({ changed: true });
      expect(calls).toEqual([
        ["stop", "--time", "1", "openmapx-valhalla"],
        ["inspect", "--format", "{{.State.Running}}", "openmapx-valhalla"],
      ]);
    });

    it("reports readiness from the tile and extract timestamps", async () => {
      const inspect = async (tile: string | null, tar: string | null) => {
        const runtime = runtimeWith(async (_file, args) => {
          const path = args.at(-1);
          const value = path === "/custom_files/valhalla_tiles" ? tile : tar;
          if (value === null) throw new Error("stat failed");
          return { stdout: `${value}\n`, stderr: "" };
        });
        return dispatchOpsOperation(runtime, { kind: "valhalla.traffic.inspect" }, context());
      };

      // No extract at all.
      await expect(inspect("200", null)).resolves.toEqual({ state: "not_ready" });
      // Tiles newer than the extract.
      await expect(inspect("300", "200")).resolves.toEqual({ state: "not_ready" });
      // Extract newer than the tiles.
      await expect(inspect("100", "200")).resolves.toEqual({ state: "ready" });
      // Unreadable tile directory with an extract present is inconclusive, not
      // a rebuild trigger.
      await expect(inspect(null, "200")).resolves.toEqual({ state: "unknown" });
    });

    it("requires a coherent maintenance generation manifest before reporting ready", async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), "valhalla-generation-inspect-"));
      const sharedDir = join(dataRoot, "valhalla", "osm-pbf");
      mkdirSync(sharedDir, { mode: 0o755, recursive: true });
      const runtime = createDockerRuntime({
        stack: {
          infraDir: "/trusted",
          composePath: "/trusted/compose.yml",
        },
        fileExists: () => false,
        ownedServices,
        trafficDataRoot: dataRoot,
        execFile: async (_file, args) => ({
          stdout:
            args[0] === "exec"
              ? args.at(-1) === "/custom_files/traffic.tar"
                ? "200\n"
                : "100\n"
              : "",
          stderr: "",
        }),
      });

      await expect(
        dispatchOpsOperation(runtime, { kind: "valhalla.traffic.inspect" }, context()),
      ).resolves.toEqual({ state: "not_ready" });

      const generation = "b".repeat(64);
      writeFileSync(
        join(sharedDir, "traffic-generations.json"),
        JSON.stringify({
          schemaVersion: 1,
          graphGeneration: generation,
          extractGeneration: generation,
          waysToEdgesGeneration: generation,
          completedAt: new Date().toISOString(),
        }),
        { mode: 0o644 },
      );
      await expect(
        dispatchOpsOperation(runtime, { kind: "valhalla.traffic.inspect" }, context()),
      ).resolves.toEqual({ state: "ready" });

      rmSync(dataRoot, { recursive: true, force: true });
    });

    it("reports a manifest the watchdog is re-checking as inconclusive, not as a rebuild", async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), "valhalla-generation-unverified-"));
      const sharedDir = join(dataRoot, "valhalla", "osm-pbf");
      mkdirSync(sharedDir, { mode: 0o755, recursive: true });
      const calls: string[][] = [];
      const runtime = createDockerRuntime({
        stack: {
          infraDir: "/trusted",
          composePath: "/trusted/compose.yml",
        },
        fileExists: () => false,
        trafficDataRoot: dataRoot,
        execFile: async (_file, args) => {
          calls.push([...args]);
          return { stdout: "100\n", stderr: "" };
        },
      });
      writeFileSync(join(sharedDir, "traffic-generations.unverified.json"), "{}", { mode: 0o644 });

      await expect(
        dispatchOpsOperation(runtime, { kind: "valhalla.traffic.inspect" }, context()),
      ).resolves.toEqual({ state: "unknown" });
      expect(calls).toEqual([]);

      rmSync(dataRoot, { recursive: true, force: true });
    });

    it("produces way_edges.txt on the shared mount and hands it to the data owner", async () => {
      const calls: string[][] = [];
      const timeouts: number[] = [];
      const runtime = runtimeWith(async (_file, args, options) => {
        calls.push([...args]);
        timeouts.push(options.timeout);
        return { stdout: "", stderr: "" };
      });

      await expect(
        dispatchOpsOperation(runtime, { kind: "valhalla.traffic.refreshWaysToEdges" }, context()),
      ).resolves.toEqual({ changed: true });

      // A whole-country graph already takes minutes; the operation's own bound applies.
      expect(timeouts[0]).toBe(30 * 60_000);
      expect(calls).toEqual([
        [
          "exec",
          "openmapx-valhalla",
          "valhalla_ways_to_edges",
          "-c",
          "/custom_files/valhalla.json",
        ],
        [
          "exec",
          "openmapx-valhalla",
          "chown",
          CHOWN_ID,
          "/custom_files/valhalla_tiles/way_edges.txt",
        ],
      ]);
    });
  });

  it("fails closed for complex typed effects that later migration slices must wire", async () => {
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async () => ({ stdout: "", stderr: "" }),
    });
    await expect(
      dispatchOpsOperation(
        runtime,
        {
          expectedCurrentRevisionId: null,
          expectedSourceRevision: "00000000-0000-4000-8000-000000000000",
          coordinatorMode: "require-running",
          kind: "stack.render",
          revisionId: `cfg1_${"a".repeat(43)}`,
          payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        },
        context(),
      ),
    ).rejects.toMatchObject({
      name: "OpsNotWiredError",
    });
    await expect(
      dispatchOpsOperation(runtime, { kind: "stack.stop" }, context()),
    ).rejects.toMatchObject({ name: "OpsNotWiredError" });
    await expect(
      dispatchOpsOperation(
        runtime,
        {
          kind: "service.update",
          serviceId: "api",
          expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
        },
        context(),
      ),
    ).rejects.toMatchObject({ name: "OpsNotWiredError" });
  });

  describe("stack.status", () => {
    const stackStatus = (stdout: string) =>
      dispatchOpsOperation(
        createDockerRuntime({
          stack: {
            infraDir: "/trusted",
            composePath: "/trusted/compose.yml",
          },
          fileExists: () => false,
          execFile: async (_file, args) => {
            expect(args).toEqual([
              "compose",
              "-f",
              "/trusted/compose.yml",
              "ps",
              "--format",
              "json",
            ]);
            return { stdout, stderr: "" };
          },
        }),
        { kind: "stack.status" },
        context(),
      );
    // Real `docker compose ps --format json` output; see the README beside it.
    const captured = (name: string) =>
      readFileSync(
        new URL(
          `../../../packages/core/src/services/__tests__/__fixtures__/compose-ps/${name}`,
          import.meta.url,
        ),
        "utf8",
      );

    it.each([["compose-5.6.1.stdout"], ["compose-2.21.0.stdout"], ["compose-2.20.3.stdout"]])(
      "reports every service in %s",
      async (name) => {
        await expect(stackStatus(captured(name))).resolves.toEqual({
          services: [
            { serviceId: "crashloop", state: "restarting", health: "none" },
            { serviceId: "web", state: "running", health: "none" },
            { serviceId: "worker", state: "paused", health: "none" },
          ],
        });
      },
    );

    it.each([["compose-5.6.1-empty.stdout"], ["compose-2.20.3-empty.stdout"]])(
      "reports no services for the empty stack in %s",
      async (name) => {
        await expect(stackStatus(captured(name))).resolves.toEqual({ services: [] });
      },
    );

    it("keeps the first 256 services", async () => {
      const lines = Array.from(
        { length: 300 },
        (_, index) => `{"Service":"service-${index}","State":"running"}`,
      );
      const result = await stackStatus(`${lines.join("\n")}\n`);
      expect(result.services).toHaveLength(256);
      expect(result.services.at(-1)).toEqual({
        serviceId: "service-255",
        state: "running",
        health: "unknown",
      });
    });

    it.each([
      ["healthy", "healthy"],
      ["unhealthy", "unhealthy"],
      ["starting", "starting"],
      ["none", "none"],
      ["unknown", "unknown"],
      ["", "none"],
      ["unexpected", "unknown"],
      [null, "unknown"],
      [undefined, "unknown"],
    ])("preserves Docker health %j as %s for readiness", async (health, expected) => {
      await expect(
        stackStatus(JSON.stringify({ Service: "data-manager", State: "running", Health: health })),
      ).resolves.toEqual({
        services: [{ serviceId: "data-manager", state: "running", health: expected }],
      });
    });

    it.each([
      ['{"Service":"web","State":"running"}\nnot json\n'],
      ['[\n  {"Service":"web","State":"running"}\n]\n'],
      ['"web"\n'],
    ])("refuses output that is not Compose's: %j", async (stdout) => {
      await expect(stackStatus(stdout)).rejects.toThrow("Contained process failed");
    });
  });

  it("inspects only the fixed Dawarich services and provisioning marker", async () => {
    vi.stubEnv("DOMAIN", "inherited.example");
    const calls: string[][] = [];
    const environments: Array<NodeJS.ProcessEnv | undefined> = [];
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async (_file, args, options) => {
        calls.push([...args]);
        environments.push(options.env);
        if (args.includes("ps")) {
          // One object per line, as Compose 2.21 and later print it.
          return {
            stdout: [
              { Service: "dawarich-app", State: "running" },
              { Service: "dawarich-sidekiq", State: "running" },
              { Service: "dawarich-postgis", State: "running" },
              { Service: "dawarich-redis", State: "running" },
            ]
              .map((entry) => `${JSON.stringify(entry)}\n`)
              .join(""),
            stderr: "",
          };
        }
        return {
          stdout: args.includes("dawarich-app")
            ? "0123456789abcdef0123456789abcdef\n"
            : "fedcba9876543210fedcba9876543210\n",
          stderr: "",
        };
      },
    });

    await expect(
      dispatchOpsOperation(runtime, { kind: "dawarich.provisioning.inspect" }, context()),
    ).resolves.toEqual({
      services: [
        { serviceId: "dawarich-app", state: "running" },
        { serviceId: "dawarich-sidekiq", state: "running" },
        { serviceId: "dawarich-postgis", state: "running" },
        { serviceId: "dawarich-redis", state: "running" },
      ],
      appliedGenerations: {
        app: "0123456789abcdef0123456789abcdef",
        worker: "fedcba9876543210fedcba9876543210",
      },
    });
    expect(calls).toEqual([
      ["compose", "-f", "/trusted/compose.yml", "ps", "--format", "json"],
      [
        "compose",
        "-f",
        "/trusted/compose.yml",
        "exec",
        "-T",
        "dawarich-app",
        "printenv",
        "OPENMAPX_PROVISIONING_GENERATION",
      ],
      [
        "compose",
        "-f",
        "/trusted/compose.yml",
        "exec",
        "-T",
        "dawarich-sidekiq",
        "printenv",
        "OPENMAPX_PROVISIONING_GENERATION",
      ],
    ]);
    // Compose runs with only the variables it needs; interpolation reads `.env`.
    expect(environments).toEqual(calls.map(() => services.composeEnvironment()));
    expect(environments[0]).not.toHaveProperty("DOMAIN");
  });

  it("follows one fixed service with a bounded duration and typed event emitter", async () => {
    const emitted: Array<{ stream: "stdout" | "stderr"; message: string }> = [];
    const followLogs = vi.fn(async (_file, args, options) => {
      expect(args).toEqual(["logs", "--follow", "--tail=20", "a".repeat(64)]);
      expect(options.timeout).toBe(3_000);
      options.onLine("stdout", "ready");
      options.onLine("stderr", "bounded warning");
      return { lines: 2, truncated: false };
    });
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async () => ({ stdout: "", stderr: "" }),
      followLogs,
    });

    await expect(
      dispatchOpsOperation(
        runtime,
        {
          kind: "service.logs.follow",
          serviceId: "redis",
          tail: 20,
          maxDurationSeconds: 3,
        },
        {
          ...context(),
          emitLog: (stream, message) => emitted.push({ stream, message }),
        },
      ),
    ).resolves.toEqual({ lines: 2, truncated: false });
    expect(emitted).toEqual([
      { stream: "stdout", message: "ready" },
      { stream: "stderr", message: "bounded warning" },
    ]);
  });

  it.each(["credentials", "encoded-budget"])(
    "bounds snapshot %s through the production adapter",
    async (kind) => {
      const stdout =
        kind === "credentials"
          ? "Authorization: Be\rar\rer\rsnapshot-secret-value\nready\n"
          : Array.from({ length: 1000 }, () => `newest-${'"'.repeat(900)}\n`).join("");
      expect(Buffer.byteLength(stdout)).toBeLessThan(1024 * 1024);
      const runtime = createDockerRuntime({
        stack: {
          infraDir: "/trusted",
          composePath: "/trusted/compose.yml",
        },
        fileExists: () => false,
        ownedServices,
        execFile: async () => ({ stdout, stderr: "" }),
      });
      const result = await dispatchOpsOperation(
        runtime,
        { kind: "service.logs", serviceId: "redis", tail: 1000 },
        context(),
      );
      expect(JSON.stringify(result)).not.toContain("snapshot-secret-value");
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024 * 1024);
      expect(result.lines.length).toBeLessThanOrEqual(1000);
      if (kind === "credentials") expect(result.lines).toContain("ready");
      else expect(result.truncated).toBe(true);
    },
  );

  it("bounds snapshot log lines in UTF-8 bytes and reports truncation", async () => {
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: async () => ({ stdout: `${"😀".repeat(1_500)}\nsecond\nthird\n`, stderr: "" }),
    });
    const result = await dispatchOpsOperation(
      runtime,
      { kind: "service.logs", serviceId: "redis", tail: 2 },
      context(),
    );
    expect(result.truncated).toBe(true);
    expect(result.lines).toHaveLength(2);
    expect(Buffer.byteLength(result.lines[0] ?? "", "utf8")).toBeLessThanOrEqual(4_096);
  });

  it("decodes split UTF-8 follow chunks and contains callback failures", async () => {
    const messages: string[] = [];
    await expect(
      runContainedLogProcess(
        process.execPath,
        [
          "-e",
          "process.stdout.write(Buffer.from([0xf0,0x9f])); setTimeout(()=>process.stdout.end(Buffer.from([0x98,0x80,0x0a])),10)",
        ],
        {
          signal: new AbortController().signal,
          timeout: 1_000,
          maxBuffer: 1_024,
          onLine: (_stream, message) => messages.push(message),
        },
      ),
    ).resolves.toEqual({ lines: 1, truncated: false });
    expect(messages).toEqual(["😀"]);

    await expect(
      runContainedLogProcess(process.execPath, ["-e", "console.log('line')"], {
        signal: new AbortController().signal,
        timeout: 1_000,
        maxBuffer: 1_024,
        onLine: () => {
          throw new Error("sink secret");
        },
      }),
    ).rejects.toThrow("Contained log process failed");
  });

  it("caps newline-flood event work and reports self-limit truncation", async () => {
    let emitted = 0;
    await expect(
      runContainedLogProcess(
        process.execPath,
        ["-e", "process.stdout.write('x\\n'.repeat(600000)); setInterval(()=>{},1000)"],
        {
          signal: new AbortController().signal,
          timeout: 10_000,
          maxBuffer: 1024 * 1024,
          onLine: () => {
            emitted += 1;
          },
        },
      ),
    ).resolves.toEqual({ lines: 2_000, truncated: true });
    expect(emitted).toBe(2_000);
  });

  it.each([
    ["nonzero", "process.stdout.write('x'.repeat(5000)+'\\n'); process.exit(7)"],
    ["signal", "process.stdout.write('x'.repeat(5000)+'\\n'); process.kill(process.pid,'SIGTERM')"],
  ])("does not hide a real child %s after content truncation", async (_label, script) => {
    await expect(
      runContainedLogProcess(process.execPath, ["-e", script], {
        signal: new AbortController().signal,
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        onLine: () => undefined,
      }),
    ).rejects.toThrow("Contained log process failed");
  });

  it("terminates a signal-ignoring child and bounds captured output", async () => {
    const controller = new AbortController();
    const root = mkdtempSync(join(tmpdir(), "openmapx-contained-child-"));
    const ready = join(root, "ready");
    const startedAt = Date.now();
    const hung = runContainedProcess(
      process.execPath,
      [
        "-e",
        "require('node:fs').writeFileSync(process.argv[1],'ready'); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)",
        ready,
      ],
      { signal: controller.signal, timeout: 5_000, maxBuffer: 1_024, killGraceMs: 20 },
    );
    for (let attempt = 0; attempt < 100 && !existsSync(ready); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(existsSync(ready)).toBe(true);
    controller.abort();
    await expect(hung).rejects.toThrow("Contained process failed");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    rmSync(root, { recursive: true, force: true });

    await expect(
      runContainedProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(2048))"], {
        signal: new AbortController().signal,
        timeout: 5_000,
        maxBuffer: 1_024,
        killGraceMs: 20,
      }),
    ).rejects.toThrow("Contained process failed");
  });

  describe("stdin", () => {
    const options = {
      signal: new AbortController().signal,
      timeout: 5_000,
      maxBuffer: 1_024,
      killGraceMs: 20,
    };
    it("writes stdin to the child and closes it", async () => {
      const result = await runContainedProcess("cat", [], { ...options, stdin: "secret-line\n" });
      expect(result.stdout).toBe("secret-line\n");
    });
    it("gives the child no stdin when none is passed", async () => {
      expect((await runContainedProcess("cat", [], options)).stdout).toBe("");
    });
  });

  it("does not pass the agent's store-lock flag or control context to a child it gives its own environment", async () => {
    vi.stubEnv("OPENMAPX_BACKUP_STORE_LOCK_HELD", "1");
    vi.stubEnv("OPENMAPX_CONTROL_CHILD", "1");
    vi.stubEnv("OPENMAPX_CHILD_ENV_PROBE", "kept");
    const script =
      "process.stdout.write(JSON.stringify([process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD ?? null, process.env.OPENMAPX_CONTROL_CHILD ?? null, process.env.OPENMAPX_CHILD_ENV_PROBE ?? null]))";
    const { stdout } = await runContainedProcess(process.execPath, ["-e", script], {
      signal: new AbortController().signal,
      timeout: 5_000,
      maxBuffer: 1_024,
      killGraceMs: 20,
    });
    expect(JSON.parse(stdout)).toEqual([null, null, "kept"]);
  });

  it("cancels an extended lifecycle command and contains its process group", async () => {
    const controller = new AbortController();
    const root = mkdtempSync(join(tmpdir(), "openmapx-lifecycle-cancel-"));
    const ready = join(root, "ready");
    const marker = join(root, "late-side-effect");
    const script = `
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      const descendant = [
        'const { writeFileSync } = require("node:fs")',
        'process.on("SIGTERM", () => {})',
        'writeFileSync(process.argv[1], "ready")',
        'setTimeout(() => writeFileSync(process.argv[2], "late"), 5_000)',
        'setInterval(() => {}, 1000)',
      ].join(";");
      spawn(process.execPath, ["-e", descendant, process.argv[1], process.argv[2]], {
        stdio: "ignore",
      });
      setInterval(() => {}, 1000);
    `;
    const runtime = createDockerRuntime({
      stack: {
        infraDir: "/trusted",
        composePath: "/trusted/compose.yml",
      },
      fileExists: () => false,
      ownedServices,
      execFile: (_file, _args, options) =>
        runContainedProcess(process.execPath, ["-e", script, ready, marker], {
          ...options,
          killGraceMs: 20,
        }),
    });
    const operation = dispatchOpsOperation(
      runtime,
      { kind: "service.stop", serviceId: "motis" },
      { ...context("motis"), signal: controller.signal },
    );
    const rejected = expect(operation).rejects.toThrow("Contained process failed");
    try {
      const readyDeadline = Date.now() + 4_000;
      while (!existsSync(ready) && Date.now() < readyDeadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(existsSync(ready)).toBe(true);
      controller.abort();
      await rejected;
      await new Promise((resolve) => setTimeout(resolve, 5_500));
      expect(existsSync(marker)).toBe(false);
    } finally {
      controller.abort();
      await rejected;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["action", "follow", "stream"] as const)(
    "contains a residual TERM-ignoring descendant for %s authority",
    async (kind) => {
      const root = mkdtempSync(join(tmpdir(), "openmapx-contained-group-"));
      const marker = join(root, "late-side-effect");
      const grandchildScript = [
        'const { writeFileSync } = require("node:fs")',
        'process.on("SIGTERM", () => {})',
        `setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "late"), 2_400)`,
        "setInterval(() => {}, 1000)",
      ].join(";");
      const parentScript = [
        'const { spawn } = require("node:child_process")',
        `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" })`,
        "setTimeout(() => process.exit(0), 50)",
      ].join(";");

      const operation =
        kind === "action"
          ? runContainedProcess(process.execPath, ["-e", parentScript], {
              signal: new AbortController().signal,
              timeout: 5_000,
              maxBuffer: 1_024,
              killGraceMs: 20,
            })
          : kind === "stream"
            ? runContainedStreamingProcess(process.execPath, ["-e", parentScript], {
                signal: new AbortController().signal,
                timeout: 5000,
                killGraceMs: 20,
                onLine: () => undefined,
                redact: (x) => x,
              })
            : runContainedLogProcess(process.execPath, ["-e", parentScript], {
                signal: new AbortController().signal,
                timeout: 5_000,
                maxBuffer: 1_024,
                onLine: () => undefined,
              });

      await expect(operation).rejects.toThrow(/Contained .*process failed|Operation failed/);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(existsSync(marker)).toBe(false);
      rmSync(root, { recursive: true, force: true });
    },
    12_000,
  );
});

describe("streaming process stdout capture", () => {
  it("returns stdout as written across chunks without emitting or redacting it", async () => {
    const lines: Array<[string, string]> = [];
    // Written in pieces, as a pipe delivers a long line, with a split UTF-8 character.
    const script = [
      "const out = (text) => new Promise((done) => process.stdout.write(text, () => setTimeout(done, 20)))",
      "(async () => {",
      "  console.error('progress on stderr')",
      "  await out('note\\n{\"checks\":')",
      "  await out(Buffer.from([0x5b, 0x22, 0xc3]))",
      "  await out(Buffer.from([0xa9, 0x22, 0x5d]))",
      "  await out('} token=abc\\n')",
      "})()",
    ].join(";");
    const result = await runContainedStreamingProcess(process.execPath, ["-e", script], {
      signal: new AbortController().signal,
      timeout: 5000,
      onLine: (stream, message) => lines.push([stream, message]),
      redact: (message) => message.replace("abc", "[redacted]"),
      captureStdout: { maxBytes: 1024 },
    });
    expect(result.stdout).toBe('note\n{"checks":["é"]} token=abc\n');
    expect(lines.every(([stream]) => stream === "stderr")).toBe(true);
    expect(result.tail).toEqual([{ stream: "stderr", message: "progress on stderr" }]);
  });

  it("stops a child that writes more than the bound and fails with runtime", async () => {
    const completion = runContainedStreamingProcess(
      process.execPath,
      ["-e", "setInterval(() => process.stdout.write('x'.repeat(512)), 5)"],
      {
        signal: new AbortController().signal,
        timeout: 10_000,
        killGraceMs: 20,
        onLine: () => undefined,
        redact: (x) => x,
        captureStdout: { maxBytes: 4096 },
      },
    );
    await expect(completion).rejects.toMatchObject({
      name: "OpsExecutionFailure",
      errorClass: "runtime",
    });
  });

  it("returns no stdout when nothing asks for it", async () => {
    const result = await runContainedStreamingProcess(
      process.execPath,
      ["-e", "console.log('shown')"],
      {
        signal: new AbortController().signal,
        timeout: 5000,
        onLine: () => undefined,
        redact: (x) => x,
      },
    );
    expect(result.stdout).toBeUndefined();
    expect(result.tail).toEqual([{ stream: "stdout", message: "shown" }]);
  });
});

describe("durable streaming process containment", () => {
  it("does not kill a noisy successful child when projection fails", async () => {
    const diagnostics = await runContainedStreamingProcess(
      process.execPath,
      [
        "-e",
        "for(let i=0;i<2048;i++) console.log('x'.repeat(1024));console.error('last-diagnostic');",
      ],
      {
        signal: new AbortController().signal,
        timeout: 5000,
        onLine: () => {
          throw Error("projection failed");
        },
        redact: (x) => x,
      },
    );
    expect(diagnostics).toMatchObject({
      truncated: true,
      tail: expect.arrayContaining([{ stream: "stderr", message: "last-diagnostic" }]),
    });
    expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThanOrEqual(16 * 1024);
  });
  it.each(["abort", "deadline"] as const)(
    "contains descendants on explicit %s with short safe errors",
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), "openmapx-stream-containment-"));
      const ready = join(root, "ready");
      const marker = join(root, "marker");
      const script = `const {spawn}=require('node:child_process');process.on('SIGTERM',()=>{});spawn(process.execPath,['-e', ${JSON.stringify("process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],'ready');setTimeout(()=>require('node:fs').writeFileSync(process.argv[2],'late'),5000);setInterval(()=>{},1000)")},process.argv[1],process.argv[2]],{stdio:'ignore'});console.error('password=private');setInterval(()=>{},1000);`;
      const controller = new AbortController();
      const completion = runContainedStreamingProcess(
        process.execPath,
        ["-e", script, ready, marker],
        {
          signal: controller.signal,
          timeout: mode === "deadline" ? 3500 : 10_000,
          killGraceMs: 20,
          onLine: () => undefined,
          redact: (x) => x,
        },
      );
      const rejected = expect(completion).rejects.toMatchObject({
        name: "OpsExecutionFailure",
        errorClass: mode === "deadline" ? "timeout" : "runtime",
      });
      try {
        await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 3000 });
        if (mode === "abort") controller.abort();
        await rejected;
        const failure = await completion.catch((x) => x);
        expect(JSON.stringify(failure.failureResult)).not.toContain("private");
        await new Promise((resolve) => setTimeout(resolve, 5100));
        expect(existsSync(marker)).toBe(false);
      } finally {
        controller.abort();
        await rejected;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

it("streams the actual default fixed Docker human output without the JSON collector limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-fixed-docker-"));
  const ready = join(root, "ready");
  const release = join(root, "release");
  writeFileSync(
    join(root, "docker"),
    `#!${process.execPath}\nconst{writeFileSync,existsSync}=require('node:fs');console.log('phase-one');writeFileSync(${JSON.stringify(ready)},'ready');const timer=setInterval(()=>{if(existsSync(${JSON.stringify(release)})){clearInterval(timer);process.stdout.write('x'.repeat(2*1024*1024)+'\\nlast-diagnostic\\n');}},5);`,
    { mode: 0o644 },
  );
  chmodSync(join(root, "docker"), 0o700);
  vi.stubEnv("PATH", root + delimiter + process.env.PATH);
  const seen: string[] = [];
  const runtime = createDockerRuntime({
    stack: {
      infraDir: root,
      composePath: join(root, "compose.yml"),
    },
    fileExists: () => false,
  });
  const completion = dispatchOpsOperation(
    runtime,
    { kind: "service.restart", serviceId: "redis" },
    {
      ...context(),
      emitLog: (_s, line) => {
        seen.push(line);
      },
    },
  );
  void completion.catch(() => undefined);
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 2000 });
    await vi.waitFor(() => expect(seen).toContain("phase-one"), { timeout: 2000 });
    writeFileSync(release, "go", { mode: 0o644 });
    await expect(completion).resolves.toEqual({ changed: true });
    expect(seen).toContain("last-diagnostic");
  } finally {
    writeFileSync(release, "go", { mode: 0o644 });
    await completion.catch(() => undefined);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("recoverInterruptedTrafficMaintenance", () => {
  const fingerprint = "b".repeat(64);
  const fence = `${JSON.stringify({
    schemaVersion: 1,
    operationId: fingerprint,
    plan: "rebuild-extract",
    startedAt: "2026-10-30T15:44:08.055Z",
  })}\n`;
  const job = (
    state: "failed" | "succeeded",
    errorClass: "recovery_required" | "runtime" | undefined,
    submittedAt = "2026-10-30T15:44:08.048Z",
  ) => ({
    operation: { kind: "valhalla.traffic.maintain", plan: "rebuild-extract" } as OpsOperation,
    operationFingerprint: fingerprint,
    state,
    ...(errorClass ? { errorClass } : {}),
    submittedAt,
  });
  const withDataRoot = async (
    files: Record<string, string>,
    body: (dataRoot: string, shared: string) => Promise<void>,
  ) => {
    const dataRoot = mkdtempSync(join(tmpdir(), "valhalla-fence-recovery-"));
    const shared = join(dataRoot, "valhalla", "osm-pbf");
    mkdirSync(shared, { recursive: true });
    for (const [name, contents] of Object.entries(files)) {
      writeFileSync(join(shared, name), contents);
    }
    try {
      await body(dataRoot, shared);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  };
  const docker =
    (calls: string[][], answers: { remaining?: string; running?: string } = {}) =>
    async (_file: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === "ps") return { stdout: answers.remaining ?? "", stderr: "" };
      if (args[0] === "inspect") return { stdout: answers.running ?? "false\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };

  it("releases the fence of a job the agent was stopped in", async () => {
    await withDataRoot(
      {
        ".traffic-maintenance.json": fence,
        "traffic-generations.json": "{}\n",
        "traffic-generations.unverified.json": "{}\n",
      },
      async (dataRoot, shared) => {
        const calls: string[][] = [];
        await expect(
          recoverInterruptedTrafficMaintenance({
            trafficDataRoot: dataRoot,
            journalRecords: [
              job("succeeded", undefined, "2026-10-29T05:00:00.000Z"),
              job("failed", "recovery_required"),
            ],
            execFile: docker(calls),
            descriptorAnchorRoot: null,
          }),
        ).resolves.toEqual({
          state: "released",
          operationId: fingerprint,
          plan: "rebuild-extract",
        });

        expect(calls).toEqual([
          ["rm", "-f", `openmapx-valhalla-maint-${"b".repeat(16)}`],
          [
            "ps",
            "-a",
            "--filter",
            `name=^/openmapx-valhalla-maint-${"b".repeat(16)}$`,
            "--format",
            "{{.Names}}",
          ],
          ["stop", "--time", "1", "openmapx-valhalla"],
          ["inspect", "--format", "{{.State.Running}}", "openmapx-valhalla"],
        ]);
        expect(calls.some((call) => call[0] === "start")).toBe(false);
        expect(readdirSync(shared).sort()).toEqual([
          `.traffic-maintenance.interrupted-${"b".repeat(16)}.json`,
        ]);
        expect(
          readFileSync(
            join(shared, `.traffic-maintenance.interrupted-${"b".repeat(16)}.json`),
            "utf8",
          ),
        ).toBe(fence);
      },
    );
  });

  it("releases the fence of an interrupted job another release recorded", async () => {
    await withDataRoot({ ".traffic-maintenance.json": fence }, async (dataRoot, shared) => {
      const calls: string[][] = [];
      await expect(
        recoverInterruptedTrafficMaintenance({
          trafficDataRoot: dataRoot,
          journalRecords: [job("succeeded", undefined, "2026-10-29T05:00:00.000Z")],
          // The operation is in a form this release cannot read; the
          // fingerprint and the interruption are in the kept row.
          foreignRecords: [
            {
              state: "failed",
              submittedAt: "2026-10-30T15:44:08.048Z",
              row: {
                operation: { kind: "valhalla.traffic.maintain", plan: { later: true } },
                operationFingerprint: fingerprint,
                state: "failed",
                errorClass: "recovery_required",
              },
            },
          ],
          execFile: docker(calls),
          descriptorAnchorRoot: null,
        }),
      ).resolves.toEqual({ state: "released", operationId: fingerprint, plan: "rebuild-extract" });
      expect(existsSync(join(shared, ".traffic-maintenance.json"))).toBe(false);
    });
  });

  it("keeps the fence when only another operation's job is interrupted", async () => {
    await withDataRoot({ ".traffic-maintenance.json": fence }, async (dataRoot) => {
      await expect(
        recoverInterruptedTrafficMaintenance({
          trafficDataRoot: dataRoot,
          journalRecords: [
            { ...job("failed", "recovery_required"), operationFingerprint: "c".repeat(64) },
          ],
          execFile: docker([]),
          descriptorAnchorRoot: null,
        }),
      ).resolves.toEqual({ state: "kept", reason: "the journal holds no job for the fence" });
    });
  });

  it("keeps the fence of a job that failed on its own", async () => {
    await withDataRoot(
      { ".traffic-maintenance.json": fence, "traffic-generations.json": "{}\n" },
      async (dataRoot, shared) => {
        const calls: string[][] = [];
        await expect(
          recoverInterruptedTrafficMaintenance({
            trafficDataRoot: dataRoot,
            journalRecords: [
              job("failed", "recovery_required", "2026-10-28T05:00:00.000Z"),
              job("failed", "runtime"),
            ],
            execFile: docker(calls),
            descriptorAnchorRoot: null,
          }),
        ).resolves.toEqual({ state: "kept", reason: "its job failed on its own" });
        expect(calls).toEqual([]);
        expect(existsSync(join(shared, ".traffic-maintenance.json"))).toBe(true);
        expect(existsSync(join(shared, "traffic-generations.json"))).toBe(true);
      },
    );
  });

  it("keeps a fence written long after the interrupted job it shares a fingerprint with", async () => {
    await withDataRoot({ ".traffic-maintenance.json": fence }, async (dataRoot, shared) => {
      const calls: string[][] = [];
      await expect(
        recoverInterruptedTrafficMaintenance({
          trafficDataRoot: dataRoot,
          // The fence's own (failed, since pruned) job is gone; an older
          // interrupted rebuild with the same fingerprint is retained.
          journalRecords: [job("failed", "recovery_required", "2026-10-20T05:00:00.000Z")],
          execFile: docker(calls),
          descriptorAnchorRoot: null,
        }),
      ).resolves.toEqual({ state: "kept", reason: "the journal holds no job for the fence" });
      expect(calls).toEqual([]);
      expect(existsSync(join(shared, ".traffic-maintenance.json"))).toBe(true);
    });
  });

  it("keeps the fence when the journal holds no job for it", async () => {
    await withDataRoot({ ".traffic-maintenance.json": fence }, async (dataRoot, shared) => {
      await expect(
        recoverInterruptedTrafficMaintenance({
          trafficDataRoot: dataRoot,
          journalRecords: [],
          execFile: docker([]),
          descriptorAnchorRoot: null,
        }),
      ).resolves.toEqual({ state: "kept", reason: "the journal holds no job for the fence" });
      expect(existsSync(join(shared, ".traffic-maintenance.json"))).toBe(true);
    });
  });

  it.each([
    ["its maintenance container survives removal", { remaining: "openmapx-valhalla-maint-x\n" }],
    ["Valhalla still runs", { running: "true\n" }],
  ])("keeps the fence when %s", async (_case, answers) => {
    await withDataRoot(
      { ".traffic-maintenance.json": fence, "traffic-generations.json": "{}\n" },
      async (dataRoot, shared) => {
        await expect(
          recoverInterruptedTrafficMaintenance({
            trafficDataRoot: dataRoot,
            journalRecords: [job("failed", "recovery_required")],
            execFile: docker([], answers),
            descriptorAnchorRoot: null,
          }),
        ).resolves.toMatchObject({ state: "kept" });
        expect(existsSync(join(shared, ".traffic-maintenance.json"))).toBe(true);
        expect(existsSync(join(shared, "traffic-generations.json"))).toBe(true);
      },
    );
  });

  it("does nothing without a fence", async () => {
    await withDataRoot({ "traffic-generations.json": "{}\n" }, async (dataRoot, shared) => {
      const calls: string[][] = [];
      await expect(
        recoverInterruptedTrafficMaintenance({
          trafficDataRoot: dataRoot,
          journalRecords: [job("failed", "recovery_required")],
          execFile: docker(calls),
          descriptorAnchorRoot: null,
        }),
      ).resolves.toEqual({ state: "none" });
      expect(calls).toEqual([]);
      expect(existsSync(join(shared, "traffic-generations.json"))).toBe(true);
    });
  });

  it("refuses a fence replaced by a symlink", async () => {
    await withDataRoot({}, async (dataRoot, shared) => {
      const outside = join(dataRoot, "outside.json");
      writeFileSync(outside, fence);
      symlinkSync(outside, join(shared, ".traffic-maintenance.json"));
      await expect(
        recoverInterruptedTrafficMaintenance({
          trafficDataRoot: dataRoot,
          journalRecords: [job("failed", "recovery_required")],
          execFile: docker([]),
          descriptorAnchorRoot: null,
        }),
      ).rejects.toThrow();
      expect(lstatSync(join(shared, ".traffic-maintenance.json")).isSymbolicLink()).toBe(true);
    });
  });
});
