import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rootLeaseAdmission } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { renderComposeForRepo } from "../src/commands/compose";
import { CommunityRepositoryStore } from "../src/lib/community-repositories";
import { SettingsInputError } from "../src/lib/extension-admin";
import { ExtensionChangeError, executeExtensionChange } from "../src/lib/extension-execution";
import {
  extensionStores,
  HostExtensionError,
  planExtensionInstall,
  reconcileStableExtension,
  reviewHostExtension,
  sendHostExtension,
} from "../src/lib/extension-host";
import { stageHostValues } from "../src/lib/extension-values";
import { artifact, type Fixture, fixture } from "./fixtures/integration-store";

// These tests refuse held targets; none waits for a holder to finish.
rootLeaseAdmission.waitMs = 250;

vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: {
      ...actual.services,
      captureReleaseServiceAuthority: () =>
        actual.services.captureReleaseServiceAuthority(
          fileURLToPath(new URL("../../../", import.meta.url)),
        ),
    },
  };
});
const id = "sample-maps",
  svc = "sample-provider",
  client = "sample-client";
const repo = "https://github.com/example/sample-maps";
const confirmation = "a".repeat(64);
const install = { id, action: "install", confirmation } as const;
const update = { id, action: "update", confirmation } as const;
const recover = () => executeExtensionChange({ id, action: "recover" });
let observed = [svc];
let f: Fixture, infra: string, secret: string, installed: string | null, running: boolean;
// These process-edge faults end the writer. Stand in for the operator's
// explicit lease resolution so the next call can enter with a fresh owner.
vi.mock("../src/lib/host-effect", async (original) => {
  const actual = await original<typeof import("../src/lib/host-effect")>();
  return {
    ...actual,
    withHostTargets: (
      input: Parameters<typeof actual.withHostTargets>[0],
      run: () => Promise<unknown>,
    ) =>
      actual.withHostTargets(
        {
          ...input,
          contained: (error) => !effects.holdUnknown && actual.hostEffectUnreported(error),
        },
        run,
      ),
  };
});
const read = () => services.readExtensionRecord(infra, id);
const effects = vi.hoisted(() => ({
  holdUnknown: false,
  links: vi.fn(),
  up: vi.fn(),
  docker: vi.fn(),
  backup: vi.fn(),
  role: vi.fn(),
  listed: vi.fn(),
  prepare: vi.fn(),
  verify: vi.fn(),
  settle: vi.fn(),
  recreate: vi.fn(),
  healthy: vi.fn(),
  consumers: vi.fn(),
}));
vi.mock("../src/commands/backup-restore-instance", async (original) => ({
  ...(await original<typeof import("../src/commands/backup-restore-instance")>()),
  restoreExtensionRoleHelper: () => ({ run: effects.role }),
}));
vi.mock("../src/lib/extension-host", async (original) => ({
  ...(await original<typeof import("../src/lib/extension-host")>()),
  reconcileStableExtension: vi.fn(),
  reviewHostExtension: vi.fn(),
  extensionStores: vi.fn(),
  sendHostExtension: vi.fn(),
}));
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerDaemonReachable: async () => true,
  localImageIds: async () => ({}),
  pulledImageIds: async () => ({}),
  dockerCompose: async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      services: {
        [svc]: { image: "local" },
        "other-service": {
          image: "other",
          depends_on: { [svc]: { condition: "service_started" } },
        },
      },
    }),
  }),
  dockerComposeStream: effects.up,
}));
vi.mock("../src/lib/image-acquisition", async (original) => ({
  ...(await original<typeof import("../src/lib/image-acquisition")>()),
  ensureComposeImages: vi.fn(),
}));
vi.mock("../src/lib/backup-common", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-common")>()),
  readBackupDatabaseState: async () => ({ replayPending: false }),
  listRunningServices: async () => new Set(running ? [svc] : []),
}));
vi.mock("../src/commands/backup", async (original) => ({
  ...(await original<typeof import("../src/commands/backup")>()),
  prepareExtensionBackup: effects.backup,
}));
vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: effects.docker,
}));
vi.mock("../src/lib/release-data-admission", () => ({
  releaseDataAdmission: {
    prepare: effects.prepare,
    verify: effects.verify,
    settle: effects.settle,
  },
}));
vi.mock("../src/lib/host-converge", () => ({
  waitForRecreatedService: effects.healthy,
  hostConvergeEffects: {
    applyLinks: effects.links,
    inventory: async () => [...inventory(), ...effects.consumers()],
    drift: async () => ({ "data-manager": "current" }),
    imageIdOf: async () => "image",
    recreate: effects.recreate,
  },
}));
vi.mock("../src/release-helper/plan", () => ({ stackContainers: async () => inventory() }));
vi.mock("../src/release-helper/render", () => ({
  inspectListedContainers: async () =>
    running
      ? observed.map((service) => JSON.stringify({ service, state: "running", health: "healthy" }))
      : [],
  helperDocker: async (args: string[]) => {
    if (args[1] === "ls") return effects.listed();
    if (args[1] === "rm") running = false;
    return args.includes("{{json .Mounts}}") ? "[]" : "";
  },
}));
function inventory() {
  return running
    ? observed.map((serviceId, index) => ({
        serviceId,
        imageId: "image",
        state: "running",
        containerId: (index ? "d" : "c").repeat(64),
        revisionId: services.currentConfigurationGeneration(infra),
      }))
    : [];
}

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: join(f.root, "git"), encoding: "utf8" }).trim();
const provider = { id, svc, client, repo };
async function offer(version: string, role = false, dependent?: "selection" | "compose") {
  const { id, svc, client, repo } = dependent
    ? {
        id: "other-extension",
        svc: "other-service",
        client: "other-client",
        repo: "https://github.com/example/other",
      }
    : provider;
  observed = [svc];
  const src = join(f.root, "git");
  const manifest = {
    id: svc,
    name: svc,
    platform: "1.0",
    version,
    quality: "community" as const,
    ...(dependent === "selection" ? { selectionDependencies: [provider.svc] } : {}),
    container: {
      ...(dependent === "compose" ? { dependsOn: [{ service: provider.svc }] } : {}),
      image: "registry.example.test/sample",
      tag: version,
      digest: `sha256:${"a".repeat(64)}`,
      memory: "256m",
      healthcheck: { type: "exec", command: ["true"] },
    },
    ...(role
      ? {
          requests: {
            platformServices: ["postgis"],
            database: { roles: [{ name: "demo_writer", privileges: ["create-schema:demo"] }] },
          },
        }
      : {}),
    configSchema: {
      type: "object",
      properties: {
        TOKEN: { type: "string", "x-openmapx-secret": true },
        ZONE: { type: "string" },
      },
    },
  };
  expect(services.communityServiceManifestProblems(manifest)).toEqual([]);
  writeFileSync(join(src, "provider/service.json"), JSON.stringify(manifest));
  git("add", "provider/service.json");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    version,
  );
  const commit = git("rev-parse", "HEAD");
  const pin = await artifact(f, client, { description: version, password: true });
  const extension: services.ExtensionDecision["manifest"] = {
    id,
    name: id,
    version,
    platform: "1.0",
    services: [{ repo, ref: commit, service: svc }],
    integrations: [{ id: client, artifact: pin.url, sha256: pin.sha256 }],
    config: [
      { key: "token", secret: true, targets: [{ component: `service:${svc}`, key: "TOKEN" }] },
      {
        key: "zone",
        default: "",
        targets: [
          { component: `service:${svc}`, key: "ZONE" },
          { component: `integration:${client}`, key: "region" },
        ],
      },
    ],
  };
  vi.mocked(reviewHostExtension).mockImplementation(
    async () =>
      ({
        preview: {
          confirmation,
          settings: [],
          problems: [],
          databaseRoles: role ? [{ name: "demo_writer", createSchemas: ["demo"] }] : [],
          providedCapabilities: [],
        },
        resolved: {
          manifest: extension,
          installedVersion: installed,
          sourceTrust: "community",
          sourceUrl: "https://example.test/extension.json",
        },
        inspected: new Map([[svc, { manifest, commit, optional: false }]]),
        inspections: { repositories: [{ url: repo, commit }], integrations: [{ id: client }] },
      }) as unknown as Awaited<ReturnType<typeof reviewHostExtension>>,
  );
  return pin;
}

beforeEach(async () => {
  vi.clearAllMocks();
  effects.holdUnknown = false;
  f = fixture();
  infra = join(f.root, "infra/docker");
  mkdirSync(join(f.root, "git/provider"), { recursive: true });
  git("init", "-q");
  mkdirSync(join(f.root, "services/alpha"), { recursive: true });
  writeFileSync(
    join(f.root, "services/alpha/service.json"),
    JSON.stringify({
      id: "alpha",
      name: "alpha",
      version: "1.0.0",
      quality: "built-in",
      container: { image: "fixture/alpha", tag: "1" },
    }),
  );
  writeFileSync(join(f.root, "pnpm-workspace.yaml"), "packages: []\n");
  for (const [k, v] of Object.entries({
    OPENMAPX_ROOT_DIR: f.root,
    OPENMAPX_RELEASE: "local",
    OPENMAPX_ENABLED_SERVICES: "",
    DOMAIN: "example.test",
    POSTGRES_PASSWORD: "p".repeat(24),
    BETTER_AUTH_SECRET: "a".repeat(32),
  }))
    vi.stubEnv(k, v);
  services.writeServiceSelectionFile(infra, ["alpha"]);
  await renderComposeForRepo({ rootDir: f.root, domain: "example.test" });
  secret = join(f.root, "token");
  writeFileSync(secret, "private-test-value\n", { mode: 0o600 });
  const store = new CommunityRepositoryStore({
    rootDir: f.root,
    uid: process.geteuid?.() ?? 0,
    loadAuthority: async () => ({ revisionId: "fixture", services: [] }),
    clone: async ({ targetDir, ref }) => {
      mkdirSync(targetDir, { recursive: true });
      execFileSync("tar", ["-xf", "-", "-C", targetDir], {
        input: execFileSync("git", ["archive", String(ref)], { cwd: join(f.root, "git") }),
      });
      return { directory: targetDir, commit: String(ref) };
    },
  });
  vi.mocked(extensionStores).mockReturnValue({ store, integrations: f.store });
  installed = null;
  running = false;
  effects.consumers.mockReturnValue([]);
  effects.listed.mockReturnValue("");
  effects.links.mockResolvedValue(undefined);
  effects.docker.mockImplementation(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
  effects.up.mockImplementation(async () => {
    running = true;
    return 0;
  });
  effects.backup.mockImplementation(async (record: services.ExtensionRecord) => {
    if (!record.pending) throw Error();
    record.pending.backup = { name: "sample-backup", complete: true, services: [svc] };
    services.writeExtensionRecord(infra, record);
  });
  vi.mocked(sendHostExtension).mockImplementation(async (request) => {
    // The same lock covers an instance dump, its record archive and the private kit.
    expect(existsSync(services.backupStoreLockPath(infra))).toBe(true);
    if (request.action === "preflight")
      return { outcome: "admitted", claims: [{ kind: "extension", name: id, source: repo }] };
    if (request.action !== "reconcile") throw Error();
    const live = services.readExtensionRecord(infra, request.target.id);
    if (!live || live.next.transactionId !== request.target.transactionId) throw Error("stale");
    expect(request.target.deltas.every((d) => d.key === "zone")).toBe(true);
    installed = live.next.state === "retained" ? null : live.next.manifest.version;
    return { outcome: "reconciled" };
  });
  await offer("1.0.0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it("keeps the original confirmation when opt-in services stay off", async () => {
  const review = await reviewHostExtension({ id });
  const component = review.resolved.manifest.services?.[0];
  if (!component) throw Error("Missing service");
  component.optional = true;
  expect(planExtensionInstall(review, [], []).preview.confirmation).toBe(confirmation);
  await executeExtensionChange(install);
  expect(running).toBe(false);
});

it("blocks confirmation for uncovered required settings only when the optional service will start", async () => {
  const review = await reviewHostExtension({ id });
  const component = review.resolved.manifest.services?.[0];
  const service = review.inspected.get(svc);
  if (!component || !service) throw Error("Missing service");
  component.optional = true;
  component.default = "on";
  service.manifest.configSchema = { ...service.manifest.configSchema, required: ["TOKEN", "ZONE"] };
  review.resolved.manifest.config = review.resolved.manifest.config?.filter(
    (entry) => entry.key !== "token",
  );
  const blocked = planExtensionInstall(review, [], []).preview;
  expect(blocked.confirmation).toBeNull();
  expect(blocked.problems).toEqual([
    expect.stringContaining(`"${svc}" requires "TOKEN"`),
    expect.stringContaining(`"${svc}" requires "ZONE"`),
  ]);
  const skipped = planExtensionInstall(review, [], [], [svc]).preview;
  expect(skipped.problems).toEqual([]);
  expect(skipped.confirmation).toMatch(/^[a-f0-9]{64}$/);
});

it("reviews dependencies and required inputs for optional services that will start", async () => {
  const review = await reviewHostExtension({ id });
  const component = review.resolved.manifest.services?.[0];
  const service = review.inspected.get(svc);
  if (!component || !service) throw Error("Missing service");
  expect(() => planExtensionInstall(review, [], [], [svc])).toThrow(/--skip-service/);
  component.optional = true;
  expect(planExtensionInstall(review, [], []).preview).toMatchObject({
    optionalServicesToStart: [],
  });
  component.default = "on";
  service.manifest.configSchema = { ...service.manifest.configSchema, required: ["TOKEN"] };
  const enabled = planExtensionInstall(review, [], []);
  expect(enabled.preview.settings).toContainEqual(
    expect.objectContaining({ key: "token", required: true }),
  );
  expect(planExtensionInstall(review, [], [], [svc]).preview.settings).toContainEqual(
    expect.objectContaining({ key: "token", required: false }),
  );
  const dependent = {
    manifest: { ...service.manifest, id: "other", selectionDependencies: [svc] },
    directory: "",
    enabled: true,
    isBuiltIn: false,
  };
  expect(() => planExtensionInstall(review, [dependent], ["other"], [svc])).toThrow(/required/);
  await expect(
    executeExtensionChange({ ...install, confirmation: enabled.preview.confirmation ?? "" }),
  ).rejects.toThrow('Required setting "token" has no value. Pass it with --set-file token=<path>');
});

it("binds skipped services to confirmation and preserves optional selections across updates", async () => {
  const optional = async (version: string, on = true) => {
    await offer(version);
    const review = await reviewHostExtension({ id });
    const component = review.resolved.manifest.services?.[0];
    if (!component) throw Error("Missing service");
    component.optional = true;
    if (on) component.default = "on";
    return review;
  };
  const review = await optional("1.1.0");
  const plan = (skip: string[]) => planExtensionInstall(review, [], [], skip);
  expect(plan([]).preview).toMatchObject({ optionalServicesToStart: [svc] });
  expect(plan([svc]).preview).toMatchObject({ optionalServicesToStart: [] });
  expect(() => plan(["unknown"])).toThrow(/--skip-service/);
  const approved = plan([]).preview.confirmation;
  const skipped = plan([svc]).preview.confirmation;
  if (!approved || !skipped) throw Error("Missing confirmation");
  await expect(
    executeExtensionChange({ ...install, confirmation: approved, skipService: [svc] }),
  ).rejects.toThrow(/review required/);
  expect(read()).toBeNull();
  await executeExtensionChange({ ...install, confirmation: skipped, skipService: [svc] });
  expect(running).toBe(false);
  expect(services.readDesiredSelection(infra).roots).toEqual(["alpha"]);
  await optional("1.2.0");
  await executeExtensionChange(update);
  expect(running).toBe(false);
  await executeExtensionChange({ id, action: "remove" });
  const reinstall = planExtensionInstall(await optional("2.0.0"), [], []);
  await executeExtensionChange({ ...install, confirmation: reinstall.preview.confirmation ?? "" });
  expect(running).toBe(true);
  await optional("2.1.0", false);
  await executeExtensionChange(update);
  expect(services.readDesiredSelection(infra).roots).toContain(svc);
  expect(running).toBe(true);
  await executeExtensionChange({ id, action: "disable" });
  await executeExtensionChange({ id, action: "enable" });
  expect(running).toBe(false);
  await optional("2.2.0");
  await executeExtensionChange(update);
  expect(services.readDesiredSelection(infra).roots).toEqual(["alpha"]);
  expect(running).toBe(false);
}, 60000);

it("keeps a default-on service's optional dependency implicit across an update", async () => {
  const { disableSelectedServices, loadRegistryWithSelection } = await import(
    "../src/lib/service-selection"
  );
  const root = "other-service";
  const directory = join(f.root, "git/other");
  mkdirSync(directory);
  const dependent = {
    ...JSON.parse(readFileSync(join(f.root, "git/provider/service.json"), "utf8")),
    id: root,
    selectionDependencies: [svc],
  };
  writeFileSync(join(directory, "service.json"), JSON.stringify(dependent));
  git("add", "other/service.json");
  const bundle = async (version: string) => {
    await offer(version);
    const review = await reviewHostExtension({ id });
    const components = review.resolved.manifest.services;
    const provider = components?.[0];
    if (!components || !provider?.ref) throw Error("Missing service");
    provider.optional = true;
    components.push({ ...provider, service: root, default: "on" });
    review.inspected.set(root, { manifest: dependent, commit: provider.ref, optional: true });
    vi.mocked(reviewHostExtension).mockResolvedValueOnce(review);
    observed = [svc, root];
    return review;
  };
  const plan = planExtensionInstall(await bundle("1.1.0"), [], []);
  expect(plan.preview).toMatchObject({ optionalServicesToStart: [svc, root] });
  await executeExtensionChange({ ...install, confirmation: plan.preview.confirmation ?? "" });
  expect(services.readDesiredSelection(infra).roots).toEqual(["alpha", root]);
  await bundle("1.2.0");
  await executeExtensionChange(update);
  expect((await loadRegistryWithSelection()).registry.get(svc)?.enabled).toBe(true);
  await disableSelectedServices([root]);
  expect((await loadRegistryWithSelection()).registry.get(svc)?.enabled).toBe(false);
}, 60000);

it("installs pinned files, updates once, changes private settings, retains, reinstalls and purges", async () => {
  await executeExtensionChange(install);
  expect(read()?.next.manifest.version).toBe("1.0.0");
  expect(running).toBe(true);
  await offer("2.0.0");
  await executeExtensionChange(update);
  expect(read()?.next.manifest.version).toBe("2.0.0");
  expect(effects.backup).toHaveBeenCalledTimes(1);
  expect(effects.backup.mock.calls[0]?.[2]).toMatchObject([{ id: svc, version: "2.0.0" }]);
  await executeExtensionChange({ id, action: "disable" });
  expect(running).toBe(false);
  await executeExtensionChange({ id, action: "disable" });
  await executeExtensionChange({ id, action: "enable" });
  expect(running).toBe(true);
  await expect(
    executeExtensionChange({ id, action: "settings", set: ["token=unsafe"] }),
  ).rejects.toThrow(/secret/);
  await executeExtensionChange({
    id,
    action: "settings",
    setFile: [`token=${secret}`],
    set: ["zone=eu"],
  });
  const saved = services.readAppliedConfiguration(infra);
  expect(saved.serviceSecrets.find((s) => s.serviceId === svc)?.values.TOKEN).toBe(
    "private-test-value",
  );
  expect(JSON.stringify(read())).not.toContain("private-test-value");
  expect(readFileSync(join(infra, ".env"), "utf8")).not.toContain("private-test-value");
  await executeExtensionChange({ id, action: "remove" });
  expect(read()?.next.state).toBe("retained");
  const kept = read();
  if (!kept?.next.retainedClaims) throw Error("No retained names");
  kept.next.retainedClaims.push({ kind: "integration", name: "former-client", source: repo });
  services.writeExtensionRecord(infra, kept);
  expect(existsSync(join(services.hostStatePaths(infra).customIntegrations, client))).toBe(false);
  await executeExtensionChange(install);
  expect(read()?.next.retainedClaims).toEqual(kept.next.retainedClaims);
  expect(
    services.readAppliedConfiguration(infra).serviceSecrets.find((s) => s.serviceId === svc)?.values
      .TOKEN,
  ).toBe("private-test-value");
  await executeExtensionChange({ id, action: "remove" });
  await expect(executeExtensionChange({ id, action: "purge", confirmed: false })).rejects.toThrow(
    /Confirm/,
  );
  await executeExtensionChange({ id, action: "purge", confirmed: true });
  await recover();
  await recover();
  expect(read()).toBeNull();
}, 60000);
it("names the update command when an installed extension is installed again", async () => {
  await executeExtensionChange(install);
  const before = read();
  await offer("2.0.0");
  await expect(executeExtensionChange(install)).rejects.toThrow(
    /already installed.*openmapx ext update sample-maps/,
  );
  expect(read()).toEqual(before);
}, 60000);

it("leaves version one intact on backup refusal or archive substitution", async () => {
  await executeExtensionChange(install);
  const first = read();
  const pin = await offer("2.0.0");
  effects.backup.mockRejectedValueOnce(Error("no room"));
  await expect(executeExtensionChange(update)).rejects.toThrow("no room");
  expect(read()).toEqual(first);
  writeFileSync(pin.path, "substitution");
  await expect(executeExtensionChange(update)).rejects.toThrow();
  expect(read()).toEqual(first);
  await recover();
  await recover();
  expect(read()).toEqual(first);
}, 60000);

const killed = () => Object.assign(Error("writer interrupted"), { isTerminated: true });
it.each(["repository", "integration", "selection", "started"] as const)(
  "undoes preparation twice after interruption at %s",
  async (point) => {
    await executeExtensionChange(install);
    const first = read();
    const revision = services.currentConfigurationGeneration(infra);
    await offer("2.0.0");
    const { store, integrations } = extensionStores();
    if (point === "repository") {
      const publish = store.publish.bind(store);
      vi.spyOn(store, "publish").mockImplementationOnce(async (...args) => {
        await publish(...args);
        throw killed();
      });
    }
    if (point === "integration") {
      const publish = integrations.publish.bind(integrations);
      vi.spyOn(integrations, "publish").mockImplementationOnce(async (...args) => {
        await publish(...args);
        throw killed();
      });
    }
    if (point === "selection") effects.links.mockRejectedValueOnce(killed());
    if (point === "started")
      effects.up.mockImplementationOnce(async () => {
        running = true;
        throw killed();
      });
    await expect(executeExtensionChange(update)).rejects.toThrow("writer interrupted");
    expect(read()?.pending?.phase).toBe("prepared");
    await expect(executeExtensionChange({ id, action: "remove" })).rejects.toThrow(/pending/);
    await expect(recover()).rejects.toThrow(/undone/);
    await recover();
    expect(services.currentConfigurationGeneration(infra)).toBe(revision);
    expect(read()).toEqual(first);
    expect(running).toBe(true);
    expect(effects.backup).toHaveBeenCalledTimes(1);
    expect(services.readIntegrationRecords(infra).records.get(client)?.pending).toBeNull();
    expect(services.loadRecordedCommunityServices(f.root)[0]?.service.manifest.version).toBe(
      "1.0.0",
    );
  },
  60000,
);

it("reconciles the stable host decision again without preparing a new change", async () => {
  await executeExtensionChange(install);
  const stable = read();
  await recover();
  expect(reconcileStableExtension).toHaveBeenCalledWith(expect.any(String), stable?.next);
  expect(read()).toEqual(stable);
});

it.each(["published", "commit", "settled"] as const)(
  "finishes a published update after interruption at %s",
  async (point) => {
    await executeExtensionChange(install);
    await offer("2.0.0");
    const call = vi.mocked(sendHostExtension).getMockImplementation();
    if (!call) throw Error();
    if (point === "settled") {
      const { store } = extensionStores();
      const settle = store.settle.bind(store);
      vi.spyOn(store, "settle").mockImplementationOnce(async (op) => {
        await settle(op);
        throw Error("lost settlement");
      });
    } else
      vi.mocked(sendHostExtension).mockImplementationOnce(async (request) => {
        if (point === "commit") await call(request);
        throw Error("offline");
      });
    await expect(executeExtensionChange(update)).rejects.toThrow(/sample-backup/);
    const txn = read()?.pending?.transactionId;
    expect(txn).toBeTruthy();
    running = false;
    await executeExtensionChange(update);
    await recover();
    await recover();
    expect(read()?.next.transactionId).toBe(txn);
    expect(read()?.pending).toBeNull();
    expect(running).toBe(true);
    expect(installed).toBe("2.0.0");
    expect(effects.backup).toHaveBeenCalledTimes(1);
  },
  60000,
);

it("does not tear down before live unload and resumes kept removal without purging", async () => {
  await executeExtensionChange(install);
  const call = vi.mocked(sendHostExtension).getMockImplementation();
  if (!call) throw Error();
  vi.mocked(sendHostExtension)
    .mockImplementationOnce(call)
    .mockRejectedValueOnce(Error("no reload"));
  await expect(executeExtensionChange({ id, action: "remove" })).rejects.toThrow(/incomplete/);
  expect(running).toBe(true);
  await expect(executeExtensionChange({ id, action: "purge", confirmed: true })).rejects.toThrow(
    /pending/,
  );
  const { store } = extensionStores();
  const remove = store.remove.bind(store);
  vi.spyOn(store, "remove").mockImplementationOnce(async (...args) => {
    await remove(...args);
    throw killed();
  });
  await expect(recover()).rejects.toThrow(/interrupted/);
  expect(read()?.next.state).toBe("retained");
  await recover();
  await recover();
  expect(read()?.pending).toBeNull();
  expect(read()?.next.state).toBe("retained");
  expect(running).toBe(false);
  vi.mocked(sendHostExtension)
    .mockImplementationOnce(call)
    .mockRejectedValueOnce(Error("reply lost"));
  await expect(executeExtensionChange({ id, action: "purge", confirmed: true })).rejects.toThrow(
    /incomplete/,
  );
  expect(read()?.pending?.action).toBe("purge");
  await recover();
  await recover();
  expect(read()).toBeNull();
}, 60000);

it("leaves no intent if review is offline, or the selection drifts during review", async () => {
  const review = vi.mocked(reviewHostExtension).getMockImplementation();
  if (!review) throw Error();
  vi.mocked(reviewHostExtension).mockRejectedValueOnce(Error("offline"));
  await expect(executeExtensionChange(install)).rejects.toThrow("offline");
  vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
    const result = await review(...args);
    services.writeServiceSelectionFile(infra, ["other"]);
    return result;
  });
  await expect(executeExtensionChange(install)).rejects.toThrow(/again/);
  expect(read()).toBeNull();
  expect(effects.up).not.toHaveBeenCalled();
});

it("checks a new denial before restarting a published update and allows disable over the earlier SQL revision", async () => {
  await executeExtensionChange(install);
  const old = read()?.next.transactionId;
  await offer("2.0.0");
  vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("denied"));
  await expect(executeExtensionChange(update)).rejects.toThrow(/sample-backup/);
  const superseded = read()?.pending?.transactionId;
  running = false;
  vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("critical"));
  await expect(recover()).rejects.toThrow("critical");
  expect(running).toBe(false);
  const call = vi.mocked(sendHostExtension).getMockImplementation();
  if (!call) throw Error();
  vi.mocked(sendHostExtension)
    .mockImplementationOnce(call)
    .mockImplementationOnce(async (request) => {
      expect(read()).toMatchObject({ previous: { transactionId: old }, pending: { superseded } });
      return call(request);
    });
  effects.links.mockRejectedValueOnce(killed());
  await expect(executeExtensionChange({ id, action: "disable" })).rejects.toThrow(/sample-backup/);
  await recover();
  expect(read()?.next.state).toBe("disabled");
  expect(running).toBe(false);
}, 60000);

it("preserves a retained volume and refuses a foreign replacement before purge", async () => {
  await executeExtensionChange(install);
  const name = "sample-volume";
  effects.docker.mockImplementation(async (_file, args: string[]) => ({
    stdout:
      args[0] === "volume" && args[1] === "ls"
        ? name
        : args[1] === "inspect"
          ? JSON.stringify({
              [services.EXTENSION_LABEL]: id,
              "com.docker.compose.project": services.STACK_PROJECT,
            })
          : "",
    stderr: "",
    exitCode: 0,
  }));
  await executeExtensionChange({ id, action: "remove" });
  expect(read()?.next.retainedVolumes).toEqual([name]);
  effects.docker.mockImplementation(async () => ({ stdout: "", stderr: "", exitCode: 0 }));
  effects.listed.mockReturnValue(name);
  await expect(executeExtensionChange({ id, action: "purge", confirmed: true })).rejects.toThrow(
    /incomplete/,
  );
  await expect(recover()).rejects.toThrow(/owner/);
  expect(effects.docker.mock.calls.some(([, args]) => args[1] === "rm")).toBe(false);
  expect(read()?.pending?.action).toBe("purge");
}, 60000);

it.each(["preparing", "prepared", "applied", "settled"] as const)(
  "resumes consumer exclusion from %s without replacing a healthy consumer twice",
  async (phase) => {
    await executeExtensionChange(install);
    const record = read();
    const revision = services.currentConfigurationGeneration(infra);
    if (!record || !revision) throw Error();
    const next = { ...record.next, transactionId: `txn1_${"d".repeat(24)}` };
    services.writeExtensionRecord(infra, {
      ...record,
      previous: record.next,
      next,
      pending: {
        phase: "published",
        action: "settings",
        revision,
        revisionBefore: revision,
        transactionId: next.transactionId,
        selectionBefore: services.readDesiredSelection(infra),
        addedRoots: [],
        runningBefore: [svc, "data-manager"],
        consumers: ["data-manager"],
        resourcesBefore: { volumes: [], networks: [], roles: [], schemas: [] },
      },
    });
    vi.spyOn(services, "configurationImageReference").mockReturnValue("local:1");
    vi.spyOn(services, "readGenerationImageIds").mockReturnValue({ "data-manager": "image" });
    let live = "previous";
    effects.consumers.mockImplementation(() => [
      { serviceId: "data-manager", imageId: "image", state: "running", revisionId: live },
    ]);
    effects.recreate.mockImplementation(async () => {
      live = revision;
      if (phase === "prepared") throw killed();
    });
    if (phase === "preparing") effects.prepare.mockRejectedValueOnce(killed());
    if (phase === "applied" || phase === "settled") effects.settle.mockRejectedValueOnce(killed());
    await expect(recover()).rejects.toThrow(/interrupted/);
    expect(read()?.pending?.fence?.phase).toBe(phase === "settled" ? "applied" : phase);
    if (phase === "settled") {
      live = "previous";
      running = false;
    }
    effects.links.mockClear();
    await recover();
    await recover();
    expect(effects.links).not.toHaveBeenCalled();
    expect(effects.recreate).toHaveBeenCalledTimes(phase === "settled" ? 2 : 1);
    if (phase === "settled") {
      expect(effects.prepare).toHaveBeenCalledTimes(2);
      expect(running).toBe(true);
    }
    if (phase !== "preparing" && phase !== "settled")
      expect(effects.healthy).toHaveBeenCalledOnce();
    expect(effects.settle).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "applied" }),
    );
    expect(read()?.pending).toBeNull();
  },
  60000,
);

it.each([true, false])(
  "undo after role creation preserves prior grants and removes only a new role (retained=%s)",
  async (retained) => {
    let exists = false;
    const inspect = () =>
      exists ? "tagged\nopenmapx:extension=sample-maps;schemas=demo\n" : "absent\n";
    const removed = vi.fn();
    effects.role.mockImplementation(async ([action]) => {
      if (action === "inspect") return inspect();
      if (action === "inspect-schema") return "owned";
      if (action === "remove") {
        removed();
        exists = false;
        return "removed\ndemo\n";
      }
      exists = true;
      return "created\n";
    });
    const dir = join(f.root, "services/postgis");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "service.json"),
      JSON.stringify({
        id: "postgis",
        name: "PostGIS",
        quality: "built-in",
        version: "1.0.0",
        container: { image: "fixture/postgis", tag: "1" },
      }),
    );
    await offer("1.0.1", true);
    if (retained) {
      await executeExtensionChange(install);
      await executeExtensionChange({ id, action: "remove" });
    }
    const first = read();
    const prior = services.readProvisionedRolePassword(infra, "demo_writer", id);
    expect(Boolean(prior)).toBe(retained);
    effects.role.mockImplementationOnce(async () => inspect());
    if (retained) effects.role.mockImplementationOnce(async () => "owned");
    effects.role
      .mockImplementationOnce(async () => inspect())
      .mockImplementationOnce(async () => {
        exists = true;
        throw killed();
      });
    await expect(executeExtensionChange(install)).rejects.toThrow("interrupted");
    expect(exists).toBe(true);
    await expect(recover()).rejects.toThrow("undone");
    await recover();
    expect(read()).toEqual(first);
    expect(exists).toBe(retained);
    expect(removed).toHaveBeenCalledTimes(retained ? 0 : 1);
    expect(services.readProvisionedRolePassword(infra, "demo_writer", id)).toBe(prior);
  },
  60000,
);

it("does not give a kept generated secret to a new recipient on reinstall", async () => {
  const review = vi.mocked(reviewHostExtension).getMockImplementation();
  if (!review) throw Error();
  function offerKey(target: string) {
    vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
      if (!review) throw Error();
      const result = await review(...args);
      const token = result.resolved.manifest.config?.find((c) => c.key === "token");
      if (!token) throw Error();
      token.generated = true;
      token.targets = [{ component: `service:${svc}`, key: target }];
      return result;
    });
  }
  offerKey("TOKEN");
  await executeExtensionChange(install);
  await executeExtensionChange({ id, action: "remove" });
  const kept = read();
  await offer("2.0.0");
  offerKey("OTHER_TOKEN");
  await expect(executeExtensionChange(install)).rejects.toThrow(/original recipients.*purge/);
  expect(read()).toEqual(kept);
  expect(running).toBe(false);
});

it("keeps a generated service key through a dropped declaration and a later reintroduction", async () => {
  const generated = () => {
    const review = vi.mocked(reviewHostExtension).getMockImplementation();
    if (!review) throw Error();
    vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
      const result = await review(...args);
      const token = result.resolved.manifest.config?.find((c) => c.key === "token");
      if (!token) throw Error();
      token.generated = true;
      return result;
    });
  };
  const token = () =>
    services.readAppliedConfiguration(infra).serviceSecrets.find((s) => s.serviceId === svc)?.values
      .TOKEN;
  generated();
  await executeExtensionChange(install);
  const original = token();
  expect(original).toBeTruthy();
  await offer("2.0.0");
  const review = vi.mocked(reviewHostExtension).getMockImplementation();
  if (!review) throw Error();
  vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
    const result = await review(...args);
    result.resolved.manifest.config = result.resolved.manifest.config?.filter(
      (c) => c.key !== "token",
    );
    return result;
  });
  await executeExtensionChange(update);
  expect(token()).toBeUndefined();
  expect(read()?.next.dormantGenerated).toEqual(["token"]);
  await offer("2.1.0");
  await expect(executeExtensionChange(update)).rejects.toThrow(/dormant.*original.*purge/);
  expect(token()).toBeUndefined();
  expect(read()?.next.dormantGenerated).toEqual(["token"]);
  await expect(
    executeExtensionChange({ id, action: "settings", setFile: [`token=${secret}`] }),
  ).rejects.toThrow();
  expect(token()).toBeUndefined();
  expect(read()?.next.dormantGenerated).toEqual(["token"]);
  await offer("3.0.0");
  generated();
  await executeExtensionChange(update);
  expect(token()).toBe(original);
}, 60000);

it("refuses a mixed enum mismatch and overlong plain settings before publishing", async () => {
  await executeExtensionChange(install);
  const old = read();
  for (const zone of ["elsewhere", "x".repeat(8193)]) {
    await expect(
      executeExtensionChange({ id, action: "settings", set: [`zone=${zone}`] }),
    ).rejects.toThrow(/setting/i);
    expect(read()).toEqual(old);
  }
  await executeExtensionChange({ id, action: "settings", set: ["zone=eu"] });
  expect(read()?.pending).toBeNull();
}, 60000);

it("names the setting it refuses and never its value", async () => {
  const file = (content: string) => {
    writeFileSync(secret, content);
    return { setFile: [`token=${secret}`] };
  };
  const settings = { id, action: "settings" } as const;
  const refused = async (
    input: Parameters<typeof executeExtensionChange>[0],
    message: string | RegExp,
  ) => {
    const before = read();
    const error = await executeExtensionChange(input).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(SettingsInputError);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain("hidden");
    expect(read()).toEqual(before);
  };
  await refused({ ...install, set: ["regoin=hidden"] }, 'no setting "regoin"');
  await refused({ ...install, ...file("") }, 'Setting "token" must not be empty');
  await refused({ ...install, ...file("hidden\0") }, '"token" must not contain a null character');
  await refused(
    { ...install, ...file("hidden".repeat(3000)) },
    '"token" is longer than 16384 characters',
  );
  await refused(
    { ...install, set: [`zone=${"hidden".repeat(1500)}`] },
    '"zone" is longer than 8192 characters',
  );
  const variable = services.serviceConfigEnvName(svc, "TOKEN");
  vi.stubEnv(variable, "hidden");
  await refused({ ...install, ...file("hidden") }, `"token" is already set by ${variable}`);
  vi.stubEnv(variable, undefined);
  await executeExtensionChange(install);
  await refused(settings, /at least one setting/);
  await refused({ ...settings, set: ["regoin=hidden"] }, 'no setting "regoin"');
  await refused(
    { ...settings, set: ["zone=hidden"] },
    `setting "zone" is not valid for integration "${client}"`,
  );
}, 60000);

it("gives only advice about settings that the command can follow", async () => {
  type Config = NonNullable<services.ExtensionDecision["manifest"]["config"]>;
  const key: Config[number] = {
    key: "key",
    secret: true,
    generated: true,
    targets: [{ component: `service:${svc}`, key: "KEY" }],
  };
  const layer: Config[number] = {
    key: "layer",
    secret: true,
    targets: [{ component: `integration:${client}`, key: "layer" }],
  };
  const token: Config[number] = { ...key, key: "token", generated: undefined };
  const refusal = async (config: Config, set: string[] = []) => {
    const record = {
      id,
      previous: null,
      next: { manifest: { id, config } },
      pending: { action: "settings" },
    } as unknown as services.ExtensionRecord;
    const error = await stageHostValues(infra, record, { set }, new Map()).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(SettingsInputError);
    return (error as Error).message;
  };
  const all = [key, layer, token];
  expect(await refusal(all, ["key=hidden"])).toBe(
    'Setting "key" is a generated secret and cannot be set',
  );
  expect(await refusal(all, ["layer=hidden"])).toBe(
    'Only integrations use setting "layer". Change it under Admin → Extensions → Installed',
  );
  expect(await refusal(all, ["token=hidden"])).toContain("pass it with --set-file token=<path>");
  expect(await refusal(all)).toContain("Pass at least one setting");
  expect(await refusal([key, layer])).toBe(
    "Only integrations use the settings of this extension. Change them under Admin → Extensions → Installed",
  );
  for (const config of [[key], []])
    expect(await refusal(config)).toBe("This extension has no setting that can be changed");
});

it("points to recovery when only the host still has the extension's record", async () => {
  await executeExtensionChange(install);
  const old = read();
  vi.mocked(sendHostExtension).mockRejectedValueOnce(
    new HostExtensionError("This extension is not installed.", "not-installed"),
  );
  const error = await executeExtensionChange({ id, action: "disable" }).catch(
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(ExtensionChangeError);
  expect((error as ExtensionChangeError).operatorMessage).toContain(`openmapx ext recover ${id}`);
  expect(read()).toEqual(old);
}, 60000);

it("asks the API why an extension without a host record cannot be changed", async () => {
  for (const action of ["enable", "disable", "remove", "settings"] as const) {
    vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("not installed"));
    await expect(executeExtensionChange({ id, action })).rejects.toThrow("not installed");
    expect(sendHostExtension).toHaveBeenLastCalledWith({
      action: "preflight",
      target: { id, operation: action },
    });
  }
  vi.mocked(sendHostExtension).mockClear();
  const error = await executeExtensionChange({ id, action: "disable", offline: true }).catch(
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(ExtensionChangeError);
  expect((error as ExtensionChangeError).operatorMessage).toMatch(
    /no record of this extension.*Nothing was changed/,
  );
  expect(sendHostExtension).not.toHaveBeenCalled();
  expect(read()).toBeNull();
});

it.each([true, false])(
  "preserves a generated key after a service wrote retained data before the writer died (declared before %s)",
  async (declared) => {
    const review = vi.mocked(reviewHostExtension).getMockImplementation();
    if (!review) throw Error();
    vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
      const result = await review(...args);
      if (!declared)
        result.resolved.manifest.config = result.resolved.manifest.config?.filter(
          (e) => e.key !== "token",
        );
      return result;
    });
    await executeExtensionChange(install);
    await offer("2.0.0");
    const next = vi.mocked(reviewHostExtension).getMockImplementation();
    if (!next) throw Error();
    vi.mocked(reviewHostExtension).mockImplementation(async (...args) => {
      const result = await next(...args);
      const token = result.resolved.manifest.config?.find((e) => e.key === "token");
      if (!token) throw Error();
      token.generated = true;
      return result;
    });
    const volume = "retained-data";
    effects.docker.mockImplementation(async (_file, args: string[]) => ({
      stdout:
        args[0] === "volume" && args[1] === "ls"
          ? volume
          : args[1] === "inspect"
            ? JSON.stringify({
                [services.EXTENSION_LABEL]: id,
                "com.docker.compose.project": services.STACK_PROJECT,
              })
            : "",
      exitCode: 0,
      stderr: "",
    }));
    const key = () =>
      services.readAppliedConfiguration(infra).serviceSecrets.find((s) => s.serviceId === svc)
        ?.values.TOKEN;
    let first: unknown;
    effects.up.mockImplementationOnce(async () => {
      running = true;
      first = key();
      throw killed();
    });
    await expect(executeExtensionChange(update)).rejects.toThrow(/control resolve/);
    expect(first).toBeTruthy();
    await expect(recover()).rejects.toThrow(/undone.*sample-backup/);
    await recover();
    expect(read()?.next.dormantGenerated).toEqual(["token"]);
    expect(effects.docker.mock.calls.some(([, args]) => args[1] === "rm")).toBe(false);
    await executeExtensionChange(update);
    expect(key()).toBe(first);
  },
  60000,
);

it("keeps a killed Compose 137 lease until operator resolution", async () => {
  effects.holdUnknown = true;
  const { dockerComposeStream } =
    await vi.importActual<typeof import("../src/lib/docker")>("../src/lib/docker");
  const { execa } = await vi.importActual<typeof import("execa")>("execa");
  effects.up.mockImplementationOnce(async (args: string[]) => {
    effects.docker.mockImplementationOnce(() =>
      execa("sh", ["-c", "kill -KILL $$"], { reject: false }),
    );
    const code = await dockerComposeStream(args);
    expect(code).toBe(137);
    return code;
  });
  await expect(executeExtensionChange(install)).rejects.toThrow(/control resolve/);
  expect(read()?.pending?.phase).toBe("prepared");
  expect(heldTargets(infra)).toContain(svc);
  await expect(recover()).rejects.toThrow();
  expect(read()?.pending?.phase).toBe("prepared");
}, 60000);

it("refuses a replayed purge if erasures appeared or a checkout was replaced", async () => {
  await executeExtensionChange(install);
  await executeExtensionChange({ id, action: "remove" });
  const call = vi.mocked(sendHostExtension).getMockImplementation();
  if (!call) throw Error();
  vi.mocked(sendHostExtension).mockImplementationOnce(call).mockRejectedValueOnce(killed());
  await expect(executeExtensionChange({ id, action: "purge", confirmed: true })).rejects.toThrow(
    /control resolve/,
  );
  vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("erasures pending"));
  await expect(recover()).rejects.toThrow(/erasures pending/);
  expect(read()?.pending?.action).toBe("purge");
  const mounts = join(services.hostStatePaths(infra).directory, "anonymous-volumes", id);
  mkdirSync(mounts, { recursive: true });
  writeFileSync(join(mounts, "anonymous"), "");
  effects.docker.mockImplementation(async (_file, args: string[]) => ({
    stdout:
      args[0] === "ps"
        ? "outside-container"
        : args.includes("label=com.docker.volume.anonymous")
          ? "anonymous"
          : args[1] === "inspect"
            ? JSON.stringify({ "com.docker.volume.anonymous": "" })
            : "",
    exitCode: 0,
    stderr: "",
  }));
  await expect(recover()).rejects.toThrow(/attached/);
  expect(read()?.pending?.action).toBe("purge");
  expect(effects.role).not.toHaveBeenCalled();
  effects.docker.mockImplementation(async () => ({ stdout: "", exitCode: 0, stderr: "" }));
  const [hash] = Object.keys(read()?.next.repositories ?? {});
  if (!hash) throw Error();
  const path = join(services.hostStatePaths(infra).community, hash);
  mkdirSync(path);
  await expect(recover()).rejects.toThrow(/owner/);
  expect(existsSync(path)).toBe(true);
  expect(effects.docker.mock.calls.some(([, args]) => args[1] === "rm")).toBe(false);
  rmSync(path, { recursive: true });
  await recover();
  await recover();
  expect(read()).toBeNull();
}, 60000);

it("keeps every private transaction byte intact when recovery is refused without a parent", async () => {
  await executeExtensionChange({ ...install, setFile: [`token=${secret}`] });
  const old = read()?.next;
  if (!old?.settingsRef) throw Error();
  services.writeExtensionValues(
    infra,
    old.manifest,
    `txn1_${"2".repeat(24)}`,
    services.readExtensionValues(infra, old),
  );
  const directory = join(infra, "state/extension-settings", id);
  const snapshot = () =>
    readdirSync(directory)
      .sort()
      .map((file) => [file, readFileSync(join(directory, file))]);
  const before = snapshot();
  expect(before).toHaveLength(2);
  rmSync(join(services.hostStatePaths(infra).extensions, `${id}.json`));
  vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("reinstall"));
  await expect(recover()).rejects.toThrow("reinstall");
  expect(sendHostExtension).toHaveBeenLastCalledWith({
    action: "preflight",
    target: { id, operation: "recover" },
  });
  expect(snapshot()).toEqual(before);
}, 60000);

it("sweeps interrupted private staging while preserving the live transaction", async () => {
  await executeExtensionChange({ ...install, setFile: [`token=${secret}`] });
  const old = read()?.next;
  if (!old) throw Error();
  services.writeExtensionValues(
    infra,
    old.manifest,
    `txn1_${"2".repeat(24)}`,
    services.readExtensionValues(infra, old),
  );
  await recover();
  expect(readdirSync(join(infra, "state/extension-settings", id))).toEqual([
    `${old.settingsRef}.json`,
  ]);
}, 60000);

it.each(["before", "current", "plan.json", "applied.json", "generated-routes.yml"])(
  "finishes a disabled generation interrupted at %s",
  async (point) => {
    await executeExtensionChange(install);
    const before = services.currentConfigurationGeneration(infra);
    const plan = join(infra, "state/data-manager/applied/plan.json");
    const routes = join(infra, "state/host/traefik/dynamic/generated-routes.yml");
    // Reserve a real disabled generation and leave the published decision pending.
    effects.links.mockRejectedValueOnce(killed());
    await expect(executeExtensionChange({ id, action: "disable" })).rejects.toThrow();
    const revision = read()?.pending?.revision;
    if (!before || !revision) throw Error();
    await services.makeGenerationCurrent(infra, before, {
      desiredSelection: services.readDesiredSelection(infra),
    });
    rmSync(routes, { force: true });
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      import {services} from "@openmapx/core/server";
      const [infra,revision,point]=process.argv.slice(1);
      const rename=fs.renameSync;
      fs.renameSync=(from,to)=>{
        if(point==="before" && to.endsWith("/current"))process.kill(process.pid,"SIGKILL");
        rename(from,to);
        if(to.endsWith("/"+point))process.kill(process.pid,"SIGKILL");
      };
      syncBuiltinESMExports();
      await services.makeGenerationCurrent(infra,revision,{desiredSelection:services.readDesiredSelection(infra)});
    `,
        infra,
        revision,
        point,
      ],
      { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 30000 },
    );
    expect(child.signal, child.stderr).toBe("SIGKILL");
    expect(services.currentConfigurationGeneration(infra)).toBe(
      point === "before" ? before : revision,
    );
    await recover();
    await recover();
    const active = services.currentConfigurationGeneration(infra);
    if (point !== "before") expect(active).toBe(revision);
    expect(services.readServiceSelectionView(infra).applied.revisionId).toBe(active);
    expect(JSON.parse(readFileSync(plan, "utf8")).revisionId).toBe(active);
    expect(existsSync(routes)).toBe(true);
    expect(read()?.pending).toBeNull();
  },
  60000,
);

it.each(["file", "default"] as const)(
  "undo restores separately saved %s roots on every retry",
  async (source) => {
    await executeExtensionChange(install);
    const current = read();
    const revisionBefore = services.currentConfigurationGeneration(infra);
    if (!current || !revisionBefore) throw Error();
    if (source === "default") services.removeServiceSelectionFile(infra);
    else services.writeServiceSelectionFile(infra, [svc]);
    const selectionBefore = services.readDesiredSelection(infra);
    const next = { ...current.next, transactionId: `txn1_${"7".repeat(24)}` };
    const pending = {
      action: "settings" as const,
      phase: "prepared" as const,
      transactionId: next.transactionId,
      revisionBefore,
      revision: revisionBefore,
      selectionBefore,
      runningBefore: [],
      addedRoots: [],
      resourcesBefore: { roles: [], schemas: [], networks: [], volumes: [] },
    };
    services.writeExtensionRecord(infra, { ...current, next, previous: current.next, pending });
    effects.links.mockRejectedValueOnce(killed());
    await expect(recover()).rejects.toThrow(/control resolve/);
    expect(services.readDesiredSelection(infra)).toEqual(selectionBefore);
    await expect(recover()).rejects.toThrow(/undone/);
    await recover();
    expect(services.readDesiredSelection(infra)).toEqual(selectionBefore);
    expect(services.readServiceSelectionView(infra).applied.revisionId).toBe(revisionBefore);
  },
  60000,
);

it("does not undo over an unrelated selection edit or replacement integration", async () => {
  await executeExtensionChange(install);
  await offer("2.0.0");
  effects.links.mockRejectedValueOnce(killed());
  await expect(executeExtensionChange(update)).rejects.toThrow(/control resolve/);
  const desired = services.readDesiredSelection(infra);
  const { disableSelectedServices } = await import("../src/lib/service-selection");
  await expect(disableSelectedServices([svc])).rejects.toThrow(/recovery/);
  services.writeServiceSelectionFile(infra, ["operator"]);
  await expect(recover()).rejects.toThrow(/selection/);
  expect(services.readDesiredSelection(infra).roots).toEqual(["operator"]);
  services.writeServiceSelectionFile(infra, desired.roots);
  const replacement = join(
    services.hostStatePaths(infra).customIntegrations,
    client,
    "manifest.json",
  );
  writeFileSync(replacement, "replacement");
  await expect(recover()).rejects.toThrow();
  expect(readFileSync(replacement, "utf8")).toBe("replacement");
}, 60000);

it("refuses a PostgreSQL engine hold before starting an extension", async () => {
  const actual = services.holdEngineServices;
  vi.spyOn(services, "holdEngineServices").mockImplementationOnce(async (...args) => {
    const result = await actual(...args);
    result.holds.push({ serviceId: svc, heldImage: "retained", imageMajor: 18, foundMajors: [17] });
    return result;
  });
  await expect(executeExtensionChange(install)).rejects.toThrow(/engine hold/);
  expect(effects.up).not.toHaveBeenCalled();
  expect(read()).toBeNull();
}, 60000);

it("rechecks the integration constraints of a stored mixed setting", async () => {
  await executeExtensionChange({ ...install, set: ["zone=eu"] });
  const old = read();
  await offer("2.0.0");
  const review = vi.mocked(reviewHostExtension).getMockImplementation();
  if (!review) throw Error();
  vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => ({
    ...(await review(...args)),
    schemas: new Map([[client, { configSchema: { properties: { region: { enum: ["us"] } } } }]]),
  }));
  await expect(executeExtensionChange(update)).rejects.toThrow(
    `setting "zone" is not valid for integration "${client}"`,
  );
  expect(read()).toEqual(old);
  expect(effects.backup).not.toHaveBeenCalled();
}, 60000);

it("does not inject settings into a retired provider or a replacement owner", async () => {
  await executeExtensionChange({ ...install, setFile: [`token=${secret}`] });
  const { overlayHostValues } = await import("../src/lib/extension-overlay");
  const { loadedRegistry } = await import("../src/lib/extension-runtime");
  const loaded = (await loadedRegistry()).get(svc);
  if (!loaded) throw Error();
  for (const inventory of [[], [{ ...loaded, extension: { id: "other", approvedGrants: [] } }]]) {
    const input = {
      domain: "example.test",
      selectedRoots: [svc],
      serviceConfigs: [],
      serviceSecrets: services.readAppliedConfiguration(infra).serviceSecrets,
    };
    expect(input.serviceSecrets.find((s) => s.serviceId === svc)?.values.TOKEN).toBe(
      "private-test-value",
    );
    overlayHostValues(infra, input, inventory);
    expect(input.serviceSecrets.find((s) => s.serviceId === svc)?.values.TOKEN).toBeUndefined();
  }
}, 60000);

it("never delivers a dormant generated secret to SQL or to another source", async () => {
  const change = (mode: "generate" | "mixed" | "foreign" | "ordinary") => {
    const review = vi.mocked(reviewHostExtension).getMockImplementation();
    if (!review) throw Error();
    vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
      const result = await review(...args);
      const entry = result.resolved.manifest.config?.find((c) => c.key === "token");
      if (!entry) throw Error();
      entry.generated = mode !== "ordinary";
      if (mode === "foreign")
        result.resolved.sourceUrl = "https://other.example.test/extension.json";
      if (mode === "mixed" || mode === "ordinary")
        entry.targets.push({ component: `integration:${client}`, key: "password" });
      return result;
    });
  };
  change("generate");
  await executeExtensionChange(install);
  await offer("2.0.0");
  change("ordinary");
  await expect(executeExtensionChange(update)).rejects.toThrow(/dormant/);
  const review = vi.mocked(reviewHostExtension).getMockImplementation();
  if (!review) throw Error();
  vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
    const result = await review(...args);
    result.resolved.manifest.config = result.resolved.manifest.config?.filter(
      (c) => c.key !== "token",
    );
    return result;
  });
  await executeExtensionChange(update);
  expect(read()?.next.dormantGenerated).toEqual(["token"]);
  const prior = read();
  if (!prior) throw Error();
  expect(services.readExtensionValues(infra, prior.next).some((v) => v.key === "token")).toBe(
    false,
  );
  expect(services.readExtensionValues(infra, prior.next, true)).toContainEqual(
    expect.objectContaining({ key: "token", dormant: true }),
  );
  await offer("3.0.0");
  change("foreign");
  await expect(executeExtensionChange(update)).rejects.toThrow(/same source/);
  change("mixed");
  await expect(executeExtensionChange(update)).rejects.toThrow(/dormant/);
  expect(read()).toEqual(prior);
}, 60000);

it("takes over a denied update's fence and refreshes the last settled consumer", async () => {
  await executeExtensionChange(install);
  const baseline = services.currentConfigurationGeneration(infra);
  await offer("2.0.0");
  vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("offline"));
  await expect(executeExtensionChange(update)).rejects.toThrow(/offline/);
  const record = read();
  if (!record?.pending || !baseline) throw Error();
  record.pending.consumers = ["data-manager"];
  services.writeExtensionRecord(infra, record);
  vi.spyOn(services, "configurationImageReference").mockReturnValue("local:1");
  const pins = vi.spyOn(services, "readGenerationImageIds").mockReturnValue({});
  await expect(recover()).rejects.toThrow(/Consumer image/);
  expect(effects.prepare).not.toHaveBeenCalled();
  pins.mockImplementation(
    (_infra, rev): Record<string, string> => (rev === baseline ? { "data-manager": "image" } : {}),
  );
  let live = baseline;
  effects.consumers.mockImplementation(() => [
    { serviceId: "data-manager", imageId: "image", state: "running", revisionId: live },
  ]);
  effects.recreate.mockRejectedValueOnce(killed()).mockImplementation(async ({ revisionId }) => {
    live = revisionId;
  });
  await expect(recover()).rejects.toThrow(/control resolve/);
  expect(read()?.pending?.fence?.phase).toBe("prepared");
  vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("denied"));
  await expect(recover()).rejects.toThrow(/disable.*denied/);
  await executeExtensionChange({ id, action: "disable" });
  expect(effects.settle).toHaveBeenCalledWith(expect.objectContaining({ outcome: "contained" }));
  expect(live).toBe(services.currentConfigurationGeneration(infra));
  expect(read()?.pending).toBeNull();
}, 60000);

it("rejects a selection edit between inspection and intent publication", async () => {
  const write = services.withConfigurationGenerationWriter;
  vi.spyOn(services, "withConfigurationGenerationWriter").mockImplementationOnce((...args) => {
    services.writeServiceSelectionFile(infra, ["other"]);
    return write(...args);
  });
  await expect(executeExtensionChange(install)).rejects.toThrow(/selection/);
  expect(services.readDesiredSelection(infra).roots).toEqual(["other"]);
  expect(read()).toBeNull();
});

it("forces recreation for unchanged service images and rotated secret mount contents", async () => {
  await executeExtensionChange({ ...install, setFile: [`token=${secret}`] });
  const review = vi.mocked(reviewHostExtension).getMockImplementation();
  if (!review) throw Error();
  const prior = await review({ id });
  await offer("2.0.0");
  const updated = vi.mocked(reviewHostExtension).getMockImplementation();
  if (!updated) throw Error();
  vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
    const result = await updated(...args);
    result.resolved.manifest.services = prior.resolved.manifest.services;
    result.inspections.repositories = prior.inspections.repositories;
    result.inspected = prior.inspected;
    return result;
  });
  await executeExtensionChange(update);
  expect(effects.up.mock.lastCall?.[0]).toContain("--force-recreate");
  writeFileSync(secret, "rotated");
  await executeExtensionChange({ id, action: "settings", setFile: [`token=${secret}`] });
  expect(effects.up.mock.lastCall?.[0]).toContain("--force-recreate");
  expect(
    services.readAppliedConfiguration(infra).serviceSecrets.find((s) => s.serviceId === svc)?.values
      .TOKEN,
  ).toBe("rotated");
}, 60000);

it("stops a published purge before deleting a replacement or a newly admitted name", async () => {
  await executeExtensionChange(install);
  await executeExtensionChange({ id, action: "remove" });
  let created = "original";
  let listed = "sample-data";
  const labels = JSON.stringify({
    [services.EXTENSION_LABEL]: id,
    "com.docker.compose.project": services.STACK_PROJECT,
  });
  effects.docker.mockImplementation(async (_file, args: string[]) => ({
    stdout:
      args[0] === "volume" && args[1] === "ls"
        ? listed
        : args[1] === "inspect"
          ? args[3]?.includes("CreatedAt")
            ? `${created} ${labels}`
            : labels
          : "",
    stderr: "",
    exitCode: 0,
  }));
  const call = vi.mocked(sendHostExtension).getMockImplementation();
  if (!call) throw Error();
  vi.mocked(sendHostExtension).mockImplementationOnce(call).mockRejectedValueOnce(killed());
  await expect(executeExtensionChange({ id, action: "purge", confirmed: true })).rejects.toThrow(
    /control resolve/,
  );
  listed += "\nlate-data";
  await expect(recover()).rejects.toThrow(/owner/);
  listed = "sample-data";
  created = "replacement";
  await expect(recover()).rejects.toThrow(/Purge resource changed/);
  expect(effects.docker.mock.calls.some(([, args]) => args[1] === "rm")).toBe(false);
  expect(read()?.pending?.action).toBe("purge");
}, 60000);

it.each(["selection", "compose"] as const)(
  "requires explicit deselection after a denied update with a %s dependency",
  async (dependency) => {
    const { disableSelectedServices, enableSelectedServices } = await import(
      "../src/lib/service-selection"
    );
    await executeExtensionChange(install);
    installed = null;
    running = false;
    await offer("1.0.1", false, dependency);
    await executeExtensionChange({ ...install, id: "other-extension" });
    installed = "1.0.0";
    await offer("2.0.0");
    const baseline = read();
    for (const action of ["disable", "remove"] as const) {
      await expect(executeExtensionChange({ id, action })).rejects.toThrow(
        "openmapx services disable other-service",
      );
      expect(read()).toEqual(baseline);
      expect(running).toBe(true);
    }
    // An operator-selected root also pulls the provider in transitively.
    const path = join(f.root, "services/alpha/service.json");
    writeFileSync(
      path,
      JSON.stringify({
        ...JSON.parse(readFileSync(path, "utf8")),
        selectionDependencies: ["other-service"],
      }),
    );
    vi.mocked(sendHostExtension).mockRejectedValueOnce(Error("critical advisory"));
    await expect(executeExtensionChange(update)).rejects.toThrow(/critical advisory/);
    const disable = { id, action: "disable" } as const;
    await expect(executeExtensionChange(disable)).rejects.toThrow(
      "openmapx ext disable sample-maps --deselect other-service",
    );
    expect(running).toBe(false);
    await expect(recover()).rejects.toThrow("openmapx ext disable sample-maps --deselect alpha");
    await expect(disableSelectedServices(["alpha"])).rejects.toThrow(/recovery/);
    await expect(enableSelectedServices(["unrelated"])).rejects.toThrow(/recovery/);
    await expect(executeExtensionChange({ id: "unrelated", action: "disable" })).rejects.toThrow(
      /pending/,
    );
    await expect(
      executeExtensionChange({ ...disable, deselect: ["other-service", "unrelated"] }),
    ).rejects.toThrow(/listed blocking root/);
    expect(read()?.pending?.deselectedRoots).toBeUndefined();
    await expect(
      executeExtensionChange({ ...disable, deselect: ["other-service"] }),
    ).rejects.toThrow("openmapx ext disable sample-maps --deselect alpha");
    expect(read()?.pending?.deselectedRoots).toEqual(["other-service"]);
    expect(services.readDesiredSelection(infra).roots).toContain("alpha");
    effects.links.mockRejectedValueOnce(killed());
    await expect(executeExtensionChange({ ...disable, deselect: ["alpha"] })).rejects.toThrow(
      /resolve/,
    );
    await recover();
    await recover();
    expect(read()).toMatchObject({ pending: null, next: { state: "disabled" } });
    expect(services.readDesiredSelection(infra).roots).toEqual([]);
  },
  60000,
);

it.each(["retry", "follow-up", "added recipient"])(
  "binds an interrupted generated key to the original recipients on %s",
  async (scenario) => {
    await executeExtensionChange(install);
    function generate(mixed: boolean, reverse = false) {
      const review = vi.mocked(reviewHostExtension).getMockImplementation();
      if (!review) throw Error();
      vi.mocked(reviewHostExtension).mockImplementationOnce(async (...args) => {
        const result = await review(...args);
        const token = result.resolved.manifest.config?.find((c) => c.key === "token");
        if (!token) throw Error();
        token.generated = true;
        token.targets = [{ component: `service:${svc}`, key: "TOKEN" }];
        if (mixed) token.targets.push({ component: `integration:${client}`, key: "password" });
        if (reverse) token.targets.reverse();
        return result;
      });
    }
    await offer("2.0.0");
    generate(scenario !== "added recipient");
    const token = () =>
      services.readAppliedConfiguration(infra).serviceSecrets.find((s) => s.serviceId === svc)
        ?.values.TOKEN;
    let used: unknown;
    effects.up.mockImplementationOnce(async () => {
      running = true;
      used = token();
      throw killed();
    });
    await expect(executeExtensionChange(update)).rejects.toThrow(/resolve/);
    expect(used).toMatch(/^[a-f0-9]{64}$/);
    await expect(recover()).rejects.toThrow(/undone/);
    await recover();
    const stable = read();
    if (!stable) throw Error();
    const hidden = services
      .readExtensionValues(infra, stable.next, true)
      .find((s) => "dormant" in s);
    if (!hidden || !("dormant" in hidden)) throw Error();
    expect(hidden.targets).toHaveLength(scenario === "added recipient" ? 1 : 2);
    if (scenario !== "retry") await offer("2.0.1");
    generate(true, scenario === "follow-up");
    if (scenario === "added recipient") {
      await expect(executeExtensionChange(update)).rejects.toThrow(
        /stays dormant.*original.*purge/,
      );
      expect(read()).toEqual(stable);
      expect(services.readExtensionValues(infra, stable.next, true)).toContainEqual(hidden);
      await executeExtensionChange({ id, action: "remove" });
      await executeExtensionChange({ id, action: "purge", confirmed: true });
      expect(read()).toBeNull();
      expect(readdirSync(join(infra, "state/extension-settings", id))).toEqual([]);
      return;
    }
    vi.mocked(sendHostExtension).mockImplementationOnce(async (request) => {
      if (request.action !== "reconcile") throw Error();
      expect(request.target.deltas.filter((d) => d.key === "token")).toEqual([
        { key: "token", sealed: hidden.sealed },
      ]);
      return { outcome: "reconciled" };
    });
    await executeExtensionChange(update);
    expect(token()).toBe(used);
    expect(read()?.next.dormantGenerated).toBeUndefined();
  },
  60000,
);
