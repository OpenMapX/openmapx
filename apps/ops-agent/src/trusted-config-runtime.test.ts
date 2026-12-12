import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { provisionControlDirectories } from "@openmapx/core/build-artifacts";
import {
  type OpsOperation,
  opsOperationFingerprint,
  type TrustedConfigurationPayload,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installConfigurationRuntimeFixture as installTrustedConfigurationRuntime } from "./__fixtures__/configuration-runtime";
import { configurationSource } from "./__fixtures__/configuration-source";
import { testExecution } from "./__fixtures__/execution";
import { configurationPolicyRevision } from "./configured-resource-authority";
import { createUnavailableRuntime, dispatchOpsOperation, type OpsTrustedClaim } from "./runtime";
import {
  initializeTrustedConfigurationRuntime,
  readTrustedEnabledServiceIds,
} from "./trusted-config-runtime";

const roots: string[] = [];
const repositoryRoot = join(import.meta.dirname, "..", "..", "..");
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function service(id: string): services.LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: {
        image: `example/${id}`,
        tag: "1",
        ...(id === "api" ? { environment: { DOCKER_CONFIG: "/root/.docker" } } : {}),
      },
      configSchema: {
        type: "object",
        properties: {
          PUBLIC_SETTING: { type: "string" },
          PRIVATE_SETTING: { type: "string", "x-openmapx-secret": true },
        },
      },
    },
    directory: `/trusted/services/${id}`,
    isBuiltIn: true,
    enabled: true,
  };
}

function checkedInSchema(relativePath: string): Record<string, unknown> {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, relativePath), "utf8")) as {
    configSchema: Record<string, unknown>;
  };
  return manifest.configSchema;
}

function payload(
  overrides: Partial<TrustedConfigurationPayload> = {},
): TrustedConfigurationPayload {
  return {
    domain: "maps.example.test",
    serviceConfigs: [{ serviceId: "alpha", values: { PUBLIC_SETTING: "enabled" } }],
    integrationConfigs: [{ integrationId: "routing", values: { enabled: true } }],
    serviceSecrets: [],
    ...overrides,
  };
}

function claim(
  operation: OpsOperation,
  value = payload(),
  values: Record<string, string | number | boolean | null> = {},
): OpsTrustedClaim {
  const revisionId = "revisionId" in operation ? operation.revisionId : "invalid";
  return {
    fingerprint: opsOperationFingerprint(operation),
    operation,
    source: "trusted-data",
    capability: { revisionId, values, trustedConfiguration: value },
  };
}

/** The operator's selection, as `services enable` or the admin panel leaves it. */
function select(infraDir: string, roots: string[]): void {
  const path = services.serviceSelectionPath(infraDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ selected: roots }), { mode: 0o600 });
}

const deploymentUserEnv = `UID=${process.geteuid?.() ?? 0}\nGID=${process.getegid?.() ?? 0}\n`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "openmapx-trusted-runtime-"));
  roots.push(root);
  const infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true, mode: 0o700 });
  // The whole checkout at the agent's path, as earlier releases mounted it.
  mkdirSync(join(root, "services"), { mode: 0o755, recursive: true });
  // The deployment's user, which only a host render writes into .env.
  writeFileSync(join(infraDir, ".env"), deploymentUserEnv, { mode: 0o600 });
  select(infraDir, ["alpha"]);
  const current = join(infraDir, services.CURRENT_CONFIGURATION);
  return {
    root,
    infraDir,
    current,
    generations: join(infraDir, services.CONFIGURATION_GENERATIONS),
    compose: join(current, "docker-compose.generated.yml"),
    selection: join(current, "service-selection.json"),
    hardlinks: join(current, "docker-compose.generated.hardlinks.json"),
  };
}

/** Point the current pointer at a generation, with the link text the writer uses. */
function pointCurrentAt(paths: ReturnType<typeof fixture>, revision: string): void {
  mkdirSync(dirname(paths.current), { recursive: true, mode: 0o700 });
  symlinkSync(join(relative(dirname(paths.current), paths.generations), revision), paths.current);
}

async function installSentinelGeneration(paths: ReturnType<typeof fixture>): Promise<void> {
  const oldRevision = `cfg1_${"o".repeat(43)}`;
  const oldGeneration = join(paths.generations, oldRevision);
  mkdirSync(oldGeneration, { recursive: true, mode: 0o700 });
  chmodSync(paths.generations, 0o700);
  chmodSync(oldGeneration, 0o700);
  for (const name of [
    "docker-compose.generated.yml",
    "service-selection.json",
    "docker-compose.generated.hardlinks.json",
  ])
    writeFileSync(join(oldGeneration, name), "sentinel", { mode: 0o600 });
  writeFileSync(
    join(oldGeneration, "resolved-config.generated.json"),
    JSON.stringify({
      version: 1,
      domain: "old.example.test",
      serviceConfigs: [],
      integrationConfigs: [],
    }),
    { mode: 0o600 },
  );
  pointCurrentAt(paths, oldRevision);
}

describe("ops-agent trusted configuration runtime", () => {
  it("renders from its own registry and atomically owns selection, compose, secrets, and hardlink plan", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha"), service("beta")],
      integrationSchemas: new Map([["routing", { enabled: { type: "boolean" } }]]),
      infraDir: paths.infraDir,
    });
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";
    const secretValue = Buffer.from([9, 8, 7, 6]).toString("base64url");
    select(paths.infraDir, ["beta"]);
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "serviceSelection.apply" as const,
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    const trusted = claim(
      operation,
      payload({
        selectedRoots: ["alpha"],
        serviceSecrets: [{ serviceId: "alpha", values: { PRIVATE_SETTING: secretValue } }],
      }),
    );
    const result = await dispatchOpsOperation(runtime, operation, {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: trusted,
    });
    expect(result).toEqual({
      outcome: "committed",
      revisionId,
      enabledServiceIds: ["alpha"],
      followUp: "complete",
      cleanupFailed: false,
    });
    expect(JSON.parse(readFileSync(paths.selection, "utf8"))).toEqual({ selected: ["alpha"] });
    // The new selection is the operator's from now on, for the CLI too.
    expect(JSON.parse(readFileSync(services.serviceSelectionPath(paths.infraDir), "utf8"))).toEqual(
      { selected: ["alpha"] },
    );
    expect(readFileSync(paths.compose, "utf8")).toContain("alpha:");
    expect(readFileSync(paths.compose, "utf8")).not.toContain(secretValue);
    expect(JSON.parse(readFileSync(paths.hardlinks, "utf8"))).toEqual([]);
    expect(
      readFileSync(join(paths.current, ".generated-secrets", "alpha", "PRIVATE_SETTING"), "utf8"),
    ).toBe(secretValue);
    // Compose bind-mounts a file secret keeping its owner and mode, so a container
    // running as another uid must be able to read it; the 0700 directories are
    // the host-side boundary.
    expect(
      statSync(join(paths.current, ".generated-secrets", "alpha", "PRIVATE_SETTING")).mode & 0o777,
    ).toBe(0o444);
    expect(statSync(join(paths.current, ".generated-secrets")).mode & 0o777).toBe(0o700);
    expect(statSync(join(paths.current, ".generated-secrets", "alpha")).mode & 0o777).toBe(0o700);
    await expect(initializeTrustedConfigurationRuntime(paths.infraDir)).resolves.toBeUndefined();
  });

  it("restores the default selection by removing the selection file, and nothing else", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha"), service("beta")],
      integrationSchemas: new Map([["routing", { enabled: { type: "boolean" } }]]),
      infraDir: paths.infraDir,
    });
    select(paths.infraDir, ["beta"]);
    const apply = async (selectedRoots: string[], revisionId: string) => {
      const operation = {
        ...(await configurationSource(runtime, paths.infraDir)),
        expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
        kind: "serviceSelection.apply" as const,
        revisionId,
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ selectedRoots, defaultSelection: true })),
      });
    };
    await expect(
      apply(["alpha"], "cfg1_1123456789abcdef0123456789abcdef0123456789a"),
    ).resolves.toMatchObject({ outcome: "not_committed" });
    expect(existsSync(services.serviceSelectionPath(paths.infraDir))).toBe(true);
    await expect(
      apply(
        services.normalizeServiceIds(services.DEFAULT_SELECTED_SERVICE_IDS),
        "cfg1_2123456789abcdef0123456789abcdef0123456789a",
      ),
    ).resolves.toMatchObject({ outcome: "committed" });
    expect(existsSync(services.serviceSelectionPath(paths.infraDir))).toBe(false);
    expect(services.readDesiredSelection(paths.infraDir, {}).source).toBe("default");
  });

  it("renders an env-sourced config key as a reference to the host env, never as a value", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha"), service("beta")],
      integrationSchemas: new Map([["routing", { enabled: { type: "boolean" } }]]),
      infraDir: paths.infraDir,
    });
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "stack.render" as const,
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    const trusted = claim(
      operation,
      payload({
        serviceConfigs: [{ serviceId: "alpha", values: {}, envKeys: ["PUBLIC_SETTING"] }],
      }),
    );
    await dispatchOpsOperation(runtime, operation, {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: trusted,
    });
    expect(readFileSync(paths.compose, "utf8")).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Assert the literal Compose interpolation emitted for the container.
      "PUBLIC_SETTING: ${SERVICE_ALPHA_PUBLIC_SETTING:-}",
    );
  });

  it.each([
    ["unknown service config", payload({ serviceConfigs: [{ serviceId: "missing", values: {} }] })],
    [
      "unknown config key",
      payload({ serviceConfigs: [{ serviceId: "alpha", values: { ARBITRARY_ENV: "blocked" } }] }),
    ],
    [
      "secret in environment config",
      payload({ serviceConfigs: [{ serviceId: "alpha", values: { PRIVATE_SETTING: "blocked" } }] }),
    ],
    [
      "env reference to a secret",
      payload({
        serviceConfigs: [{ serviceId: "alpha", values: {}, envKeys: ["PRIVATE_SETTING"] }],
      }),
    ],
    [
      "env reference to an undeclared key",
      payload({
        serviceConfigs: [{ serviceId: "alpha", values: {}, envKeys: ["ARBITRARY_ENV"] }],
      }),
    ],
    [
      "env reference beside a value for the same key",
      payload({
        serviceConfigs: [
          { serviceId: "alpha", values: { PUBLIC_SETTING: "x" }, envKeys: ["PUBLIC_SETTING"] },
        ],
      }),
    ],
    [
      "undeclared secret file",
      payload({ serviceSecrets: [{ serviceId: "alpha", values: { UNKNOWN_SECRET: "blocked" } }] }),
    ],
    [
      "unknown service secret",
      payload({
        serviceSecrets: [{ serviceId: "missing", values: { PRIVATE_SETTING: "blocked" } }],
      }),
    ],
    ["selection outside a selection apply", payload({ selectedRoots: ["beta"] })],
    [
      "mismatched integration",
      payload({ integrationConfigs: [{ integrationId: "missing", values: {} }] }),
    ],
  ] as const)("rejects %s before any host mutation", async (_label, invalidPayload) => {
    const paths = fixture();
    await installSentinelGeneration(paths);
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha"), service("beta")],
      integrationSchemas: new Map([["routing", { enabled: { type: "boolean" } }]]),
      infraDir: paths.infraDir,
    });
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";
    await expect(
      dispatchOpsOperation(
        runtime,
        {
          ...(await configurationSource(runtime, paths.infraDir)),
          expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
          kind: "stack.render",
          revisionId,
          payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        },
        {
          execution: testExecution(),
          signal: new AbortController().signal,
          emitLog: vi.fn(),
          claim: claim(
            {
              ...(await configurationSource(runtime, paths.infraDir)),
              expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
              kind: "stack.render",
              revisionId,
              payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            },
            invalidPayload,
          ),
        },
      ),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(
      [paths.compose, paths.selection, paths.hardlinks].map((path) => readFileSync(path, "utf8")),
    ).toEqual(["sentinel", "sentinel", "sentinel"]);
  });

  it("rejects an API baseline control environment override from the snapshot", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("api")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
    });
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "stack.render" as const,
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    select(paths.infraDir, ["api"]);
    await expect(
      dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(
          operation,
          payload({
            serviceConfigs: [{ serviceId: "api", values: { DOCKER_CONFIG: "/attacker/control" } }],
            integrationConfigs: [],
          }),
        ),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(existsSync(paths.current)).toBe(false);
  });

  it("synthesizes only schema-backed service/integration placeholders and selection controls", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("api"), service("alpha")],
      integrationSchemas: new Map([
        ["routing-demo", { properties: { region: { type: "string" } } }],
      ]),
      infraDir: paths.infraDir,
    });
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";
    select(paths.infraDir, ["api", "alpha"]);
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "stack.render" as const,
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await dispatchOpsOperation(runtime, operation, {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: claim(
        operation,
        payload({
          serviceConfigs: [{ serviceId: "alpha", values: {} }],
          integrationConfigs: [{ integrationId: "routing-demo", values: {} }],
        }),
      ),
    });
    const compose = readFileSync(paths.compose, "utf8");
    expect(compose).toContain("OPENMAPX_APPLIED_SERVICES: api,alpha");
    expect(compose).toContain(`SERVICE_ALPHA_PUBLIC_SETTING: \${SERVICE_ALPHA_PUBLIC_SETTING:-}`);
    expect(compose).toContain(
      `INTEGRATION_ROUTING_DEMO_REGION: \${INTEGRATION_ROUTING_DEMO_REGION:-}`,
    );
    expect(compose).not.toContain(`DOCKER_CONFIG: \${DOCKER_CONFIG:-}`);
  });

  it.each([
    ["empty provider array", { providers: [] }],
    [
      "too many providers",
      {
        providers: Array.from({ length: 21 }, (_, index) => ({ id: `p${index}`, type: "keyword" })),
      },
    ],
    ["missing required provider field", { providers: [{ id: "local", type: "ollama" }] }],
    [
      "extra nested provider field",
      { providers: [{ id: "keyword", type: "keyword", unexpected: true }] },
    ],
    ["invalid nested pattern", { providers: [{ id: "INVALID", type: "keyword" }] }],
    [
      "non-http URL",
      { providers: [{ id: "local", type: "ollama", model: "demo", baseURL: "file:///etc" }] },
    ],
    [
      "numeric lower bound",
      { providers: [{ id: "local", type: "ollama", model: "demo", timeoutMs: 249 }] },
    ],
    [
      "conditional required object",
      {
        providers: [
          {
            id: "remote",
            type: "openai-compatible",
            model: "demo",
            baseURL: "http://remote.example.test",
            local: false,
          },
        ],
      },
    ],
  ] as const)("rejects a real search-nlp schema bypass: %s", async (_label, values) => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha")],
      integrationSchemas: new Map([
        ["search-nlp", checkedInSchema("integrations/search-nlp/manifest.json")],
      ]),
      infraDir: paths.infraDir,
    });
    const revisionId = `cfg1_${"v".repeat(43)}`;
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "integrationConfig.apply" as const,
      integrationId: "search-nlp",
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(
          operation,
          payload({
            integrationConfigs: [
              {
                integrationId: "search-nlp",
                values: structuredClone(
                  values,
                ) as TrustedConfigurationPayload["integrationConfigs"][number]["values"],
              },
            ],
          }),
        ),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(existsSync(paths.current)).toBe(false);
  });

  it("rejects read-only values using the checked-in Dawarich service schema", async () => {
    const paths = fixture();
    const dawarich = service("dawarich-app");
    dawarich.manifest.configSchema = checkedInSchema("services/dawarich-app/service.json");
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [dawarich],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
    });
    const revisionId = `cfg1_${"w".repeat(43)}`;
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "serviceConfig.apply" as const,
      serviceId: "dawarich-app",
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    select(paths.infraDir, ["dawarich-app"]);
    await expect(
      dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(
          operation,
          payload({
            serviceConfigs: [
              {
                serviceId: "dawarich-app",
                values: { OPENMAPX_PROVISIONING_GENERATION: "caller-controlled" },
              },
            ],
            integrationConfigs: [],
          }),
        ),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(existsSync(paths.current)).toBe(false);
  });

  it.each([
    ["unsupported vocabulary", { type: "string", minProperties: 1 }],
    ["unsafe regular expression", { type: "string", pattern: "^(a+)+$" }],
  ] as const)("rejects %s in an agent-owned schema", async (_label, definition) => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha")],
      integrationSchemas: new Map([
        ["custom", { type: "object", properties: { value: definition } }],
      ]),
      infraDir: paths.infraDir,
    });
    const revisionId = `cfg1_${"x".repeat(43)}`;
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "integrationConfig.apply" as const,
      integrationId: "custom",
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(
          operation,
          payload({ integrationConfigs: [{ integrationId: "custom", values: { value: "aaaa" } }] }),
        ),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(existsSync(paths.current)).toBe(false);
  });

  it("inspects the sources of a service with 512 configuration fields and refuses 513 by name", async () => {
    const paths = fixture();
    mkdirSync(join(paths.infraDir, "data"), { recursive: true, mode: 0o700 });
    await provisionControlDirectories(paths.infraDir);
    const ingest = (settings: number): services.LoadedService => {
      const community = service("openconditions-ingest");
      community.isBuiltIn = false;
      community.extension = { id: "openconditions", approvedGrants: [] };
      community.manifest.quality = "community";
      community.manifest.configSchema = {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: settings }, (_, index) => [
            `OPENCONDITIONS_FEED_SETTING_${index}`,
            { type: "string" },
          ]),
        ),
      };
      return community;
    };
    const inspect = async (settings: number) => {
      const runtime = createUnavailableRuntime();
      const registered = [service("alpha"), ingest(settings)];
      installTrustedConfigurationRuntime(runtime, {
        services: registered,
        integrationSchemas: new Map(),
        loadAuthority: async () => ({
          revisionId: `authority-${settings}`,
          services: registered,
          integrationSchemas: new Map(),
        }),
        infraDir: paths.infraDir,
      });
      const operation = { kind: "configuration.sources.inspect" } as const;
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog() {},
        claim: {
          operation,
          fingerprint: opsOperationFingerprint(operation),
          source: "registry",
          capability: { revisionId: "registry-v1", values: {} },
        },
      });
    };
    const observed = await inspect(510);
    expect(
      observed.services.find((entry) => entry.serviceId === "openconditions-ingest")?.fields,
    ).toHaveLength(512);
    await expect(inspect(511)).rejects.toThrow(
      'Service "openconditions-ingest" has 513 configuration fields; a service may have at most 512',
    );
  });

  it("refreshes one agent-owned service/integration authority snapshot for install, schema update, and removal", async () => {
    const paths = fixture();
    const community = service("community-live");
    community.isBuiltIn = false;
    community.extension = { id: "community-live-ext", approvedGrants: [] };
    community.manifest.quality = "community";
    community.manifest.container.digest = `sha256:${"a".repeat(64)}`;
    community.manifest.container.memory = "256m";
    let authority = {
      revisionId: "authority-initial",
      services: [service("alpha")],
      integrationSchemas: new Map<string, Record<string, unknown>>(),
    };
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: authority.services,
      integrationSchemas: authority.integrationSchemas,
      loadAuthority: async () => authority,
      infraDir: paths.infraDir,
    });

    authority = {
      revisionId: "authority-installed",
      services: [service("alpha"), community],
      integrationSchemas: new Map([
        ["integration-live", { type: "object", properties: { region: { enum: ["eu"] } } }],
      ]),
    };
    const selectionRevision = `cfg1_${"i".repeat(43)}`;
    const selection = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "serviceSelection.apply" as const,
      revisionId: selectionRevision,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(runtime, selection, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(
          selection,
          payload({
            selectedRoots: ["community-live"],
            serviceConfigs: [{ serviceId: "community-live", values: {} }],
            integrationConfigs: [{ integrationId: "integration-live", values: { region: "eu" } }],
          }),
          { authorityRevision: configurationPolicyRevision(authority.revisionId) },
        ),
      }),
    ).resolves.toMatchObject({
      outcome: "committed",
      revisionId: selectionRevision,
      enabledServiceIds: ["community-live"],
    });
    expect(readFileSync(paths.compose, "utf8")).toContain("community-live:");

    authority = {
      ...authority,
      revisionId: "authority-schema-updated",
      integrationSchemas: new Map([
        ["integration-live", { type: "object", properties: { region: { enum: ["us"] } } }],
      ]),
    };
    const configRevision = `cfg1_${"j".repeat(43)}`;
    const config = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "integrationConfig.apply" as const,
      integrationId: "integration-live",
      revisionId: configRevision,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(runtime, config, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(
          config,
          payload({
            serviceConfigs: [{ serviceId: "community-live", values: {} }],
            integrationConfigs: [{ integrationId: "integration-live", values: { region: "eu" } }],
          }),
          { authorityRevision: configurationPolicyRevision(authority.revisionId) },
        ),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });

    authority = {
      revisionId: "authority-removed",
      services: [service("alpha")],
      integrationSchemas: new Map(),
    };
    const removedRevision = `cfg1_${"k".repeat(43)}`;
    const removed = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "serviceSelection.apply" as const,
      revisionId: removedRevision,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(runtime, removed, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(
          removed,
          payload({
            selectedRoots: ["community-live"],
            serviceConfigs: [{ serviceId: "community-live", values: {} }],
            integrationConfigs: [],
          }),
          { authorityRevision: configurationPolicyRevision(authority.revisionId) },
        ),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
  });

  it("keeps all existing outputs intact when interrupted before the commit boundary", async () => {
    const paths = fixture();
    await installSentinelGeneration(paths);
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
      beforeCommit: async () => {
        throw new Error("simulated crash");
      },
    });
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";
    await expect(
      dispatchOpsOperation(
        runtime,
        {
          ...(await configurationSource(runtime, paths.infraDir)),
          expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
          kind: "stack.render",
          revisionId,
          payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        },
        {
          execution: testExecution(),
          signal: new AbortController().signal,
          emitLog: vi.fn(),
          claim: claim(
            {
              ...(await configurationSource(runtime, paths.infraDir)),
              expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
              kind: "stack.render",
              revisionId,
              payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            },
            payload({ integrationConfigs: [] }),
          ),
        },
      ),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(
      [paths.compose, paths.selection, paths.hardlinks].map((path) => readFileSync(path, "utf8")),
    ).toEqual(["sentinel", "sentinel", "sentinel"]);
    expect(existsSync(join(paths.current, ".generated-secrets"))).toBe(false);
  });

  it("recovers a crash immediately after the one-pointer commit without reverting the new generation", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
      afterCommit: async () => {
        throw new Error("simulated post-commit crash");
      },
    });
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";
    await expect(
      dispatchOpsOperation(
        runtime,
        {
          ...(await configurationSource(runtime, paths.infraDir)),
          expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
          kind: "stack.render",
          revisionId,
          payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        },
        {
          execution: testExecution(),
          signal: new AbortController().signal,
          emitLog: vi.fn(),
          claim: claim(
            {
              ...(await configurationSource(runtime, paths.infraDir)),
              expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
              kind: "stack.render",
              revisionId,
              payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
            },
            payload({ integrationConfigs: [] }),
          ),
        },
      ),
    ).resolves.toMatchObject({ outcome: "committed", followUp: "failed" });
    await initializeTrustedConfigurationRuntime(paths.infraDir);
    expect(readFileSync(paths.compose, "utf8")).toContain("alpha:");
    expect(readFileSync(paths.selection, "utf8")).toContain("alpha");
  });

  it("resumes an identical orphan generation after a crash before the pointer swap", async () => {
    const paths = fixture();
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";

    const crashing = createUnavailableRuntime();
    installTrustedConfigurationRuntime(crashing, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
      afterGenerationRename: async () => {
        throw new Error("simulated crash");
      },
    });
    const operation = {
      ...(await configurationSource(crashing, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "stack.render" as const,
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(crashing, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ integrationConfigs: [] })),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(existsSync(paths.current)).toBe(false);
    expect(() => readTrustedEnabledServiceIds(paths.infraDir, [service("alpha")])).toThrow(
      "Trusted configuration apply failed",
    );

    const retry = createUnavailableRuntime();
    installTrustedConfigurationRuntime(retry, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
    });
    await expect(
      dispatchOpsOperation(retry, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ integrationConfigs: [] })),
      }),
    ).resolves.toMatchObject({ outcome: "committed", revisionId, enabledServiceIds: ["alpha"] });
    expect(readFileSync(paths.compose, "utf8")).toContain("alpha:");
  });

  it("rejects a dangling trusted-current pointer instead of authorizing baked selection", async () => {
    const paths = fixture();
    pointCurrentAt(paths, `cfg1_${"d".repeat(43)}`);

    await expect(initializeTrustedConfigurationRuntime(paths.infraDir)).rejects.toThrow(
      "Trusted configuration apply failed",
    );
    expect(() => readTrustedEnabledServiceIds(paths.infraDir, [service("alpha")])).toThrow(
      "Trusted configuration apply failed",
    );
  });

  it("enters recovery-only state when the current pointer disappears after activation", async () => {
    const paths = fixture();
    const revisionId = `cfg1_${"p".repeat(43)}`;

    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
    });
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "stack.render" as const,
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await dispatchOpsOperation(runtime, operation, {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: claim(operation, payload({ integrationConfigs: [] })),
    });
    unlinkSync(paths.current);

    await expect(initializeTrustedConfigurationRuntime(paths.infraDir)).resolves.toBeUndefined();
    expect(() => readTrustedEnabledServiceIds(paths.infraDir, [service("alpha")])).toThrow(
      "Trusted configuration apply failed",
    );

    await expect(
      dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ integrationConfigs: [] })),
      }),
    ).resolves.toMatchObject({ outcome: "committed", revisionId, enabledServiceIds: ["alpha"] });
    expect(readFileSync(paths.compose, "utf8")).toContain("alpha:");
  });

  it("rejects a direct replay after a post-pointer crash without reapplying", async () => {
    const paths = fixture();
    const revisionId = "cfg1_0123456789abcdef0123456789abcdef0123456789a";

    const crashing = createUnavailableRuntime();
    installTrustedConfigurationRuntime(crashing, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
      afterCommit: async () => {
        throw new Error("simulated crash");
      },
    });
    const operation = {
      ...(await configurationSource(crashing, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "stack.render" as const,
      revisionId,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(crashing, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ integrationConfigs: [] })),
      }),
    ).resolves.toMatchObject({ outcome: "committed", followUp: "failed" });
    const retry = createUnavailableRuntime();
    installTrustedConfigurationRuntime(retry, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
    });
    await expect(
      dispatchOpsOperation(retry, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ integrationConfigs: [] })),
      }),
    ).resolves.toMatchObject({
      outcome: "not_committed",
      reason: "conflict",
      currentRevisionId: revisionId,
    });
  });

  it("applies an explicit empty vault entry and removes the prior generated secret", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
    });
    const firstRevision = `cfg1_${"s".repeat(43)}`;
    const first = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "vault.apply" as const,
      serviceId: "alpha",
      revisionId: firstRevision,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await dispatchOpsOperation(runtime, first, {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: claim(
        first,
        payload({
          integrationConfigs: [],
          serviceSecrets: [{ serviceId: "alpha", values: { PRIVATE_SETTING: "fixture" } }],
        }),
      ),
    });
    expect(existsSync(join(paths.current, ".generated-secrets", "alpha", "PRIVATE_SETTING"))).toBe(
      true,
    );

    const secondRevision = `cfg1_${"t".repeat(43)}`;
    const second = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "vault.apply" as const,
      serviceId: "alpha",
      revisionId: secondRevision,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await dispatchOpsOperation(runtime, second, {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog: vi.fn(),
      claim: claim(
        second,
        payload({
          integrationConfigs: [],
          serviceSecrets: [{ serviceId: "alpha", values: {} }],
        }),
      ),
    });
    expect(existsSync(join(paths.current, ".generated-secrets"))).toBe(false);
  });

  it("retains unobserved generations and prunes after complete cleanup acquisition", async () => {
    const paths = fixture();
    const generations = paths.generations;
    mkdirSync(generations, { recursive: true, mode: 0o700 });
    chmodSync(generations, 0o700);
    for (let index = 0; index < 17; index += 1) {
      const revision = `cfg1_${index.toString().padStart(43, "a")}`;
      const directory = join(generations, revision);
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(join(directory, "service-selection.json"), "{}", { mode: 0o600 });
    }
    await initializeTrustedConfigurationRuntime(paths.infraDir);
    expect(readdirSync(generations)).toHaveLength(17);
    await services.commitConfigurationGeneration({
      infraDir: paths.infraDir,
      services: [service("alpha")],
      input: {
        domain: "example.test",
        selectedRoots: ["alpha"],
        serviceConfigs: [],
        integrationConfigs: [],
        serviceSecrets: [],
      },
      ownedServiceGenerations: [],
      observedServiceContainerIds: [],
    });
    await initializeTrustedConfigurationRuntime(paths.infraDir);
    expect(readdirSync(generations)).toHaveLength(15);
  });

  it("renders the operator's selection for every apply that does not change it", async () => {
    const paths = fixture();
    select(paths.infraDir, ["beta"]);
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha"), service("beta")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
      env: {},
    });
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "serviceConfig.apply" as const,
      serviceId: "alpha",
      revisionId: `cfg1_${"c".repeat(43)}`,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ integrationConfigs: [] })),
      }),
    ).resolves.toMatchObject({
      outcome: "committed",
      revisionId: operation.revisionId,
      enabledServiceIds: ["beta"],
    });
    const compose = readFileSync(paths.compose, "utf8");
    expect(compose).toContain("beta:");
    expect(compose).not.toContain("alpha:");
    // What was saved for alpha travels with the generation for when it is enabled.
    expect(readFileSync(join(paths.current, "resolved-config.generated.json"), "utf8")).toContain(
      '"serviceId":"alpha"',
    );
  });

  it.each([null, 18, 19])("re-enables a retained volume with candidate major %s", async (major) => {
    const paths = fixture();
    const alpha = service("alpha");
    alpha.manifest.volumes = [{ name: "data", mountAt: "/data" }];
    await services.commitConfigurationGeneration({
      infraDir: paths.infraDir,
      services: [alpha],
      input: { ...payload({ serviceConfigs: [], integrationConfigs: [] }), selectedRoots: [] },
    });
    let present = major === 19;
    const runtime = createUnavailableRuntime();
    const execFile = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "volume") return { stdout: "openmapx_data", stderr: "" };
      if (args[1] === "pull") present = true;
      if (args[1] === "inspect" && !present) throw Error("No such image");
      if (args.includes("{{json .Config.Env}}"))
        return { stdout: JSON.stringify(major ? ["PG_MAJOR=" + major] : []), stderr: "" };
      return { stdout: args[0] === "run" ? "18" : "", stderr: "" };
    });
    installTrustedConfigurationRuntime(runtime, {
      services: [alpha],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
      env: {},
      execFile,
    });
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "stack.render" as const,
      revisionId: `cfg1_${"r".repeat(43)}`,
      payloadDigest: "d".repeat(64),
    };
    const emitLog = vi.fn();
    const result = await dispatchOpsOperation(runtime, operation, {
      execution: testExecution(),
      signal: new AbortController().signal,
      emitLog,
      claim: claim(operation, payload({ serviceConfigs: [], integrationConfigs: [] })),
    });
    expect(
      emitLog.mock.calls.filter(([, line]) => line.includes("Pulling example/alpha:1")),
    ).toHaveLength(major === 19 ? 0 : 1);
    if (major !== 19) {
      expect(result).toMatchObject({ outcome: "committed" });
      expect(execFile.mock.calls.map(([, args]) => args)).toContainEqual([
        "image",
        "pull",
        "example/alpha:1",
      ]);
      expect(execFile.mock.calls.some(([, args]) => args[0] === "run")).toBe(major === 18);
      return;
    }
    expect(result).toMatchObject({ outcome: "not_committed" });
    const refused = operation.revisionId;
    const inspect = {
      kind: "configuration.failure.inspect" as const,
      attemptedRevisionId: refused,
    };
    await expect(
      dispatchOpsOperation(runtime, inspect, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: {
          fingerprint: opsOperationFingerprint(inspect),
          operation: inspect,
          source: "registry",
          capability: { revisionId: refused, values: {} },
        },
      }),
    ).resolves.toEqual({
      attemptedRevisionId: refused,
      problem: expect.stringMatching(/alpha.*18.*19.*Back up and migrate/),
      missingSettings: null,
    });
  });

  it("holds a PostgreSQL service at the current generation's image while its volume holds only the previous major", async () => {
    const paths = fixture();
    select(paths.infraDir, ["postgis"]);
    const database = (tag: string): services.LoadedService => ({
      manifest: {
        id: "postgis",
        name: "postgis",
        version: "1.0.0",
        quality: "built-in",
        container: { image: "example/postgis", tag },
        volumes: [{ name: "openmapx-pgdata", mountAt: "/var/lib/postgresql" }],
      },
      directory: "/trusted/services/postgis",
      isBuiltIn: true,
      enabled: true,
    });
    const calls: string[][] = [];
    let listing = "18\n";
    const execFile = async (_file: string, args: readonly string[]) => {
      calls.push([...args]);
      // The image of major 20 was never pulled, or was pruned.
      if (args[0] === "image" && args.at(-1) === "example/postgis:20")
        throw Error("No such image: example/postgis:20");
      if (args[0] === "image" && args[1] === "inspect" && args.length === 3)
        return { stdout: "[]\n", stderr: "" };
      if (args[0] === "image" && args.includes("{{json .Config.Env}}"))
        return {
          stdout: JSON.stringify([`PG_MAJOR=${args.at(-1) === "example/postgis:19" ? 19 : 18}`]),
          stderr: "",
        };
      if (args[0] === "image") throw Error("No such image");
      if (args[0] === "volume") return { stdout: "openmapx_openmapx-pgdata\n", stderr: "" };
      if (args[0] === "ps") return { stdout: "", stderr: "" };
      if (args[0] === "run") return { stdout: listing, stderr: "" };
      throw Error(`Unexpected docker ${args.join(" ")}`);
    };
    let runtime = createUnavailableRuntime();
    const apply = async (tag: string, revisionId: string) => {
      runtime = createUnavailableRuntime();
      installTrustedConfigurationRuntime(runtime, {
        services: [database(tag)],
        integrationSchemas: new Map(),
        infraDir: paths.infraDir,
        env: {},
        execFile,
      });
      const operation = {
        ...(await configurationSource(runtime, paths.infraDir)),
        expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
        kind: "stack.render" as const,
        revisionId,
        payloadDigest: "d".repeat(64),
      };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ serviceConfigs: [], integrationConfigs: [] })),
      });
    };
    await expect(apply("18", `cfg1_${"a".repeat(43)}`)).resolves.toMatchObject({
      outcome: "committed",
    });
    expect(calls.some((args) => args[0] === "run")).toBe(false);
    await expect(apply("19", `cfg1_${"b".repeat(43)}`)).resolves.toMatchObject({
      outcome: "committed",
    });
    expect(readFileSync(paths.compose, "utf8")).toContain("image: example/postgis:18");
    expect(services.readEngineHolds(paths.infraDir)).toEqual([
      { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: "example/postgis:18" },
    ]);
    expect(calls.find((args) => args[0] === "run")).toEqual(
      expect.arrayContaining([
        "--network",
        "none",
        "--read-only",
        "-v",
        "openmapx_openmapx-pgdata:/data:ro",
      ]),
    );
    // The next render after the volume holds a cluster of the new major pins it.
    listing = "18\n19\n";
    await expect(apply("19", `cfg1_${"c".repeat(43)}`)).resolves.toMatchObject({
      outcome: "committed",
    });
    expect(readFileSync(paths.compose, "utf8")).toContain("image: example/postgis:19");
    expect(services.readEngineHolds(paths.infraDir)).toEqual([]);
    // A candidate it cannot inspect is never taken for an image without PostgreSQL.
    const committedBefore = services.currentConfigurationGeneration(paths.infraDir);
    const refused = `cfg1_${"d".repeat(43)}`;
    await expect(apply("20", refused)).resolves.toMatchObject({
      outcome: "not_committed",
      reason: "failed",
    });
    expect(services.currentConfigurationGeneration(paths.infraDir)).toBe(committedBefore);
    expect(readFileSync(paths.compose, "utf8")).toContain("image: example/postgis:19");
    const inspect = {
      kind: "configuration.failure.inspect" as const,
      attemptedRevisionId: refused,
    };
    await expect(
      dispatchOpsOperation(runtime, inspect, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: {
          fingerprint: opsOperationFingerprint(inspect),
          operation: inspect,
          source: "registry",
          capability: { revisionId: refused, values: {} },
        },
      }),
    ).resolves.toEqual({
      attemptedRevisionId: refused,
      problem:
        "The image example/postgis:20 of postgis cannot be read to check its PostgreSQL major. Pull it and apply again.",
      missingSettings: null,
    });
  });

  it("labels and hardens the volume probe, and removes a probe container a killed caller left behind", async () => {
    const paths = fixture();
    select(paths.infraDir, ["postgis"]);
    const database = (tag: string): services.LoadedService => ({
      manifest: {
        id: "postgis",
        name: "postgis",
        version: "1.0.0",
        quality: "built-in",
        container: { image: "example/postgis", tag },
        volumes: [{ name: "openmapx-pgdata", mountAt: "/var/lib/postgresql" }],
      },
      directory: "/trusted/services/postgis",
      isBuiltIn: true,
      enabled: true,
    });
    const calls: string[][] = [];
    const execFile = async (_file: string, args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === "image" && args[1] === "inspect" && args.length === 3)
        return { stdout: "[]\n", stderr: "" };
      if (args[0] === "image" && args.includes("{{json .Config.Env}}"))
        return {
          stdout: JSON.stringify([`PG_MAJOR=${args.at(-1) === "example/postgis:19" ? 19 : 18}`]),
          stderr: "",
        };
      if (args[0] === "image") throw Error("No such image");
      if (args[0] === "volume") return { stdout: "openmapx_openmapx-pgdata\n", stderr: "" };
      if (args[0] === "ps") return { stdout: "0123456789ab\n", stderr: "" };
      if (args[0] === "rm") return { stdout: "", stderr: "" };
      if (args[0] === "run") return { stdout: "18\n", stderr: "" };
      throw Error(`Unexpected docker ${args.join(" ")}`);
    };
    const apply = async (tag: string, revisionId: string) => {
      const runtime = createUnavailableRuntime();
      installTrustedConfigurationRuntime(runtime, {
        services: [database(tag)],
        integrationSchemas: new Map(),
        infraDir: paths.infraDir,
        env: {},
        execFile,
      });
      const operation = {
        ...(await configurationSource(runtime, paths.infraDir)),
        expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
        kind: "stack.render" as const,
        revisionId,
        payloadDigest: "d".repeat(64),
      };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ serviceConfigs: [], integrationConfigs: [] })),
      });
    };
    await apply("18", `cfg1_${"a".repeat(43)}`);
    await expect(apply("19", `cfg1_${"b".repeat(43)}`)).resolves.toMatchObject({
      outcome: "committed",
    });
    const probing = calls.filter((args) => ["ps", "rm", "run"].includes(args[0] ?? ""));
    expect(probing.map((args) => args.slice(0, 5))).toEqual([
      ["ps", "--all", "--quiet", "--filter", "label=openmapx.engine-probe=postgis"],
      ["rm", "--force", "0123456789ab"],
      ["run", "--pull=never", "--rm", "--label", "openmapx.engine-probe=postgis"],
    ]);
    expect(probing[2]).toEqual(
      expect.arrayContaining([
        "openmapx.engine-probe=postgis",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "DAC_READ_SEARCH",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
      ]),
    );
    expect(probing[2]?.at(-1)).toMatch(/; timeout \d+ find /);
  });

  it("leaves the selection to the operator's override while it is set", async () => {
    const paths = fixture();
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha"), service("beta")],
      integrationSchemas: new Map(),
      infraDir: paths.infraDir,
      env: { OPENMAPX_ENABLED_SERVICES: "alpha" },
    });
    const operation = {
      ...(await configurationSource(runtime, paths.infraDir)),
      expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
      kind: "serviceSelection.apply" as const,
      revisionId: `cfg1_${"e".repeat(43)}`,
      payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    };
    await expect(
      dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation, payload({ selectedRoots: ["beta"], integrationConfigs: [] })),
      }),
    ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
    expect(readFileSync(services.serviceSelectionPath(paths.infraDir), "utf8")).toContain("alpha");
    expect(existsSync(paths.current)).toBe(false);
    await expect(
      dispatchOpsOperation(
        runtime,
        { kind: "serviceSelection.inspect" },
        {
          execution: testExecution(),
          signal: new AbortController().signal,
          emitLog: vi.fn(),
          claim: {
            fingerprint: "f".repeat(64),
            operation: { kind: "serviceSelection.inspect" },
            source: "registry",
            capability: { revisionId: "registry-v1", values: {} },
          },
        },
      ),
    ).resolves.toEqual({ source: "env", roots: ["alpha"] });
  });

  describe("configuration.hardlinks.inspect", () => {
    const revisionId = `cfg1_${"l".repeat(43)}`;
    const plan = [
      {
        source: "data/osm",
        target: "data/valhalla/osm-pbf",
        consumerService: "valhalla",
        dataType: "osm-pbf",
      },
    ];

    function applied(paths: ReturnType<typeof fixture>): void {
      const generation = join(paths.generations, revisionId);
      mkdirSync(generation, { recursive: true, mode: 0o700 });
      chmodSync(paths.generations, 0o700);
      writeFileSync(join(generation, "docker-compose.generated.yml"), "services: {}\n", {
        mode: 0o600,
      });
      writeFileSync(join(generation, "service-selection.json"), '{"selected":[]}', {
        mode: 0o600,
      });
      writeFileSync(
        join(generation, "docker-compose.generated.hardlinks.json"),
        JSON.stringify(plan),
        { mode: 0o600 },
      );
      pointCurrentAt(paths, revisionId);
    }

    const inspect = (paths: ReturnType<typeof fixture>, inspectRevision: string) => {
      const runtime = createUnavailableRuntime();
      installTrustedConfigurationRuntime(runtime, {
        services: [service("alpha")],
        integrationSchemas: new Map(),
        infraDir: paths.infraDir,
      });
      const operation = {
        kind: "configuration.hardlinks.inspect" as const,
        revisionId: inspectRevision,
      };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: {
          fingerprint: opsOperationFingerprint(operation),
          operation,
          source: "registry",
          capability: { revisionId: inspectRevision, values: {} },
        },
      });
    };

    it("returns the applied generation's plan for data-manager to apply", async () => {
      const paths = fixture();
      applied(paths);
      await expect(inspect(paths, revisionId)).resolves.toEqual({ revisionId, plan });
    });

    it("refuses when another generation has been applied since", async () => {
      const paths = fixture();
      applied(paths);
      await expect(inspect(paths, `cfg1_${"x".repeat(43)}`)).rejects.toThrow(
        "Another configuration was applied before its hardlinks",
      );
    });
  });

  it("does not commit with an override it may not use, and says why for the admin panel", async () => {
    const paths = fixture();
    // A built-in that mounts a file of the release.
    const directory = join(paths.root, "services", "alpha");
    mkdirSync(join(directory, "config"), { mode: 0o755, recursive: true });
    writeFileSync(join(directory, "config", "alpha.yml"), "release: true\n", { mode: 0o644 });
    const alpha: services.LoadedService = {
      ...service("alpha"),
      manifest: {
        ...service("alpha").manifest,
        bindMounts: [{ source: "config/alpha.yml", target: "/etc/alpha.yml" }],
      },
      directory,
    };
    const override = join(paths.infraDir, "overrides", "services", "alpha", "config", "alpha.yml");
    mkdirSync(dirname(override), { recursive: true, mode: 0o755 });
    writeFileSync(override, "users: ['op:$2y$05$secret-hash']\n", { mode: 0o644 });
    chmodSync(override, 0o664);
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [alpha],
      integrationSchemas: new Map([["routing", { enabled: { type: "boolean" } }]]),
      infraDir: paths.infraDir,
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const apply = async (revisionId: string) => {
      const operation = {
        ...(await configurationSource(runtime, paths.infraDir)),
        expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
        kind: "stack.render" as const,
        revisionId,
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation),
      });
    };
    const failure = (attemptedRevisionId: string) => {
      const operation = { kind: "configuration.failure.inspect" as const, attemptedRevisionId };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: {
          fingerprint: opsOperationFingerprint(operation),
          operation,
          source: "registry",
          capability: { revisionId: attemptedRevisionId, values: {} },
        },
      });
    };
    try {
      const refused = `cfg1_${"r".repeat(43)}`;
      await expect(apply(refused)).resolves.toMatchObject({
        outcome: "not_committed",
        reason: "failed",
      });
      const problem =
        "infra/docker/overrides/services/alpha/config/alpha.yml can't be used: group or others may write it. Render refuses it rather than use the release's file in its place: make it a regular file of yours that only you may write, or delete it.";
      await expect(failure(refused)).resolves.toEqual({
        attemptedRevisionId: refused,
        problem,
        missingSettings: null,
      });
      expect(stderr.mock.calls.flat().map(String)).toContainEqual(`${problem}\n`);
      expect(stderr.mock.calls.flat().join("")).not.toContain("secret-hash");
      expect(services.currentConfigurationGeneration(paths.infraDir)).toBeNull();

      chmodSync(override, 0o644);
      stderr.mockClear();
      const applied = `cfg1_${"a".repeat(43)}`;
      await expect(apply(applied)).resolves.toMatchObject({ outcome: "committed" });
      await expect(failure(applied)).resolves.toEqual({
        attemptedRevisionId: applied,
        problem: null,
        missingSettings: null,
      });
      // The override in use is information in the agent's log: no ⚠.
      expect(stderr.mock.calls.flat().map(String)).toContainEqual(
        "Service file overrides in use, in place of the release's files (infra/docker/overrides/services): alpha/config/alpha.yml.\n",
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("records a required setting without a value for the admin panel, naming the service and key", async () => {
    const paths = fixture();
    const alpha: services.LoadedService = {
      ...service("alpha"),
      manifest: {
        ...service("alpha").manifest,
        configSchema: {
          ...service("alpha").manifest.configSchema,
          required: ["PUBLIC_SETTING", "PRIVATE_SETTING"],
        },
      },
    };
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [alpha],
      integrationSchemas: new Map([["routing", { enabled: { type: "boolean" } }]]),
      infraDir: paths.infraDir,
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const refused = `cfg1_${"q".repeat(43)}`;
      const operation = {
        ...(await configurationSource(runtime, paths.infraDir)),
        expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
        kind: "stack.render" as const,
        revisionId: refused,
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      };
      await expect(
        dispatchOpsOperation(runtime, operation, {
          execution: testExecution(),
          signal: new AbortController().signal,
          emitLog: vi.fn(),
          claim: claim(operation),
        }),
      ).resolves.toMatchObject({ outcome: "not_committed", reason: "failed" });
      const inspect = {
        kind: "configuration.failure.inspect" as const,
        attemptedRevisionId: refused,
      };
      const stored = await dispatchOpsOperation(runtime, inspect, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: {
          fingerprint: opsOperationFingerprint(inspect),
          operation: inspect,
          source: "registry",
          capability: { revisionId: refused, values: {} },
        },
      });
      expect(stored).toEqual({
        attemptedRevisionId: refused,
        // The payload supplies PUBLIC_SETTING; the secret has no stored value.
        problem: expect.stringContaining("no value: alpha (PRIVATE_SETTING)."),
        missingSettings: [{ serviceId: "alpha", keys: ["PRIVATE_SETTING"] }],
      });
      expect(stderr.mock.calls.flat().map(String)).toContainEqual(
        `${(stored as { problem: string }).problem}\n`,
      );
      expect(services.currentConfigurationGeneration(paths.infraDir)).toBeNull();
    } finally {
      stderr.mockRestore();
    }
  });

  it("never changes .env, and refuses a commit without UID or GID, naming the host render", async () => {
    const paths = fixture();
    const env = join(paths.infraDir, ".env");
    const runtime = createUnavailableRuntime();
    installTrustedConfigurationRuntime(runtime, {
      services: [service("alpha")],
      integrationSchemas: new Map([["routing", { enabled: { type: "boolean" } }]]),
      infraDir: paths.infraDir,
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const apply = async (revisionId: string) => {
      const operation = {
        ...(await configurationSource(runtime, paths.infraDir)),
        expectedCurrentRevisionId: services.currentConfigurationGeneration(paths.infraDir),
        kind: "stack.render" as const,
        revisionId,
        payloadDigest: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
      };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: claim(operation),
      });
    };
    const failure = (attemptedRevisionId: string) => {
      const operation = { kind: "configuration.failure.inspect" as const, attemptedRevisionId };
      return dispatchOpsOperation(runtime, operation, {
        execution: testExecution(),
        signal: new AbortController().signal,
        emitLog: vi.fn(),
        claim: {
          fingerprint: opsOperationFingerprint(operation),
          operation,
          source: "registry",
          capability: { revisionId: attemptedRevisionId, values: {} },
        },
      });
    };
    // An old mtime, so a write in the same instant would still show.
    const written = (contents: string) => {
      writeFileSync(env, contents, { mode: 0o600 });
      utimesSync(env, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
      return envFileState(env);
    };
    try {
      const present = written(`DOMAIN=maps.example.test\n${deploymentUserEnv}`);
      const committed = `cfg1_${"a".repeat(43)}`;
      await expect(apply(committed)).resolves.toMatchObject({ outcome: "committed" });
      expect(envFileState(env)).toEqual(present);

      for (const [contents, missing] of [
        ["DOMAIN=maps.example.test\n# UID=1000\n", "UID or GID"],
        [`DOMAIN=maps.example.test\nUID=${process.geteuid?.() ?? 0}\n`, "GID"],
      ] as const) {
        const before = written(contents);
        const refused = `cfg1_${(missing === "GID" ? "g" : "r").repeat(43)}`;
        await expect(apply(refused)).resolves.toMatchObject({
          outcome: "not_committed",
          reason: "failed",
        });
        const problem = `infra/docker/.env sets no ${missing}, and the operations agent does not write .env: run \`openmapx compose render\` on the host, as the instance directory's owner, which writes UID and GID from that owner.`;
        await expect(failure(refused)).resolves.toEqual({
          attemptedRevisionId: refused,
          problem,
          missingSettings: null,
        });
        expect(stderr.mock.calls.flat().map(String)).toContainEqual(`${problem}\n`);
        expect(envFileState(env)).toEqual(before);
        expect(services.currentConfigurationGeneration(paths.infraDir)).toBe(committed);
      }

      // Nor is a missing one created.
      rmSync(env);
      const absent = `cfg1_${"m".repeat(43)}`;
      await expect(apply(absent)).resolves.toMatchObject({ outcome: "not_committed" });
      expect(existsSync(env)).toBe(false);
    } finally {
      stderr.mockRestore();
    }
  });
});

/**
 * What a write to `.env` would change: its bytes, its inode, its mtime and its
 * mode, read through one descriptor rather than a second lookup by path.
 */
function envFileState(path: string) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = fstatSync(descriptor, { bigint: true });
    return {
      bytes: readFileSync(descriptor, "utf8"),
      ino: stats.ino,
      mtimeNs: stats.mtimeNs,
      mode: stats.mode,
    };
  } finally {
    closeSync(descriptor);
  }
}
