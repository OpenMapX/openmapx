import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeRecordedRepository } from "../../../../../packages/core/src/services/__tests__/__fixtures__/recorded-repository";

vi.mock("../community-service-inventory", () => ({ readCommunityServices: vi.fn() }));

import { readCommunityServices } from "../community-service-inventory";

const readMock = vi.mocked(readCommunityServices);

let tmp: string;
let originalCwd: string;
let originalAgentUrl: string | undefined;

function communityService(id: string, repository: string) {
  return {
    repository,
    directory: `/srv/openmapx/infra/docker/state/ops-agent/community/${repository}/${id}`,
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      platform: "1.0",
      quality: "community",
      container: {
        image: `registry.example.test/${id}`,
        tag: "1.0.0",
        digest: `sha256:${"c".repeat(64)}`,
        memory: "256m",
      },
    },
    extensionId: "bundle-x",
    approvedGrants: ["gpu"],
  };
}

function snapshot(services: ReturnType<typeof communityService>[], problems: string[] = []) {
  return {
    revisionId: `cfg1_${"d".repeat(43)}`,
    repositories: [],
    services,
    problems,
  } as never;
}

async function loadRegistry() {
  vi.resetModules();
  return import("../service-registry.js");
}

beforeEach(() => {
  vi.useFakeTimers();
  delete process.env.OPENMAPX_ENABLED_SERVICES;
  delete process.env.OPENMAPX_APPLIED_SERVICES;
  originalAgentUrl = process.env.OPS_AGENT_URL;
  originalCwd = process.cwd();
  tmp = mkdtempSync(join(tmpdir(), "openmapx-api-community-registry-"));
  mkdirSync(join(tmp, "apps", "api"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  process.chdir(join(tmp, "apps", "api"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  readMock.mockReset();
  process.chdir(originalCwd);
  rmSync(tmp, { recursive: true, force: true });
  if (originalAgentUrl === undefined) delete process.env.OPS_AGENT_URL;
  else process.env.OPS_AGENT_URL = originalAgentUrl;
});

describe("community services in the API registry", () => {
  it("lists the recorded services, with their repository", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8787";
    readMock.mockResolvedValueOnce(snapshot([communityService("svc-one", "1".repeat(16))]));
    const registry = await loadRegistry();

    await registry.initServiceRegistry();

    const service = registry.getServiceRegistry().get("svc-one");
    expect(service).toMatchObject({
      isBuiltIn: false,
      manifest: { quality: "community" },
      extension: { id: "bundle-x", approvedGrants: ["gpu"] },
    });
    expect(registry.communityServiceRepository("svc-one")).toBe("1".repeat(16));
  });

  it("keeps the last reported services while the mount is unavailable and retries", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8787";
    readMock.mockResolvedValueOnce(snapshot([communityService("svc-one", "1".repeat(16))]));
    const registry = await loadRegistry();
    await registry.initServiceRegistry();

    readMock.mockRejectedValueOnce(new Error("unreachable"));
    await registry.initServiceRegistry();

    expect(registry.getServiceRegistry().get("svc-one")).toBeDefined();
    expect(registry.getServiceRegistryWarnings()).toContain(
      "Community service records unavailable; community services are shown as last reported.",
    );

    readMock.mockResolvedValueOnce(snapshot([communityService("svc-two", "2".repeat(16))]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(readMock).toHaveBeenCalledTimes(3);
    expect(registry.getServiceRegistry().get("svc-one")).toBeUndefined();
    expect(registry.communityServiceRepository("svc-two")).toBe("2".repeat(16));
  });

  it("does not overwrite a newer registry with a late retry snapshot", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8787";
    const registry = await loadRegistry();
    readMock.mockRejectedValueOnce(new Error("agent unavailable"));
    await registry.initServiceRegistry();
    const delayed = Promise.withResolvers<Awaited<ReturnType<typeof readCommunityServices>>>();
    readMock.mockReturnValueOnce(delayed.promise);
    await vi.advanceTimersByTimeAsync(60_000);
    readMock.mockResolvedValueOnce(snapshot([communityService("svc-new", "2".repeat(16))]));
    await registry.initServiceRegistry({ strict: true });
    registry.getServiceRegistry().applyEnabledIds(new Set(["svc-new"]));
    delayed.resolve(snapshot([communityService("svc-old", "1".repeat(16))]));
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.getServiceRegistry().get("svc-new")?.enabled).toBe(true);
    expect(registry.communityServiceRepository("svc-new")).toBe("2".repeat(16));
    expect(registry.getServiceRegistry().get("svc-old")).toBeUndefined();
  });

  it.each([true, false])(
    "retries after a failed strict init supersedes recovery (missing registry: %s)",
    async (missing) => {
      process.env.OPS_AGENT_URL = "http://ops-agent:8787";
      const registry = await loadRegistry();
      if (missing) {
        const core = await import("@openmapx/core/server");
        vi.spyOn(core.services.ServiceRegistry.prototype, "load").mockRejectedValueOnce(
          new Error("boot failure"),
        );
        readMock.mockResolvedValueOnce(snapshot([]));
        await registry.initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
        vi.restoreAllMocks();
      } else {
        readMock.mockRejectedValueOnce(new Error("agent unavailable"));
        await registry.initServiceRegistry();
      }
      const delayed = Promise.withResolvers<Awaited<ReturnType<typeof readCommunityServices>>>();
      readMock.mockReturnValueOnce(delayed.promise);
      await vi.advanceTimersByTimeAsync(60_000);
      readMock.mockRejectedValueOnce(new Error("strict failure"));
      await expect(registry.initServiceRegistry({ strict: true })).rejects.toThrow(
        "strict failure",
      );
      delayed.resolve(snapshot([communityService("svc-old", "1".repeat(16))]));
      await vi.advanceTimersByTimeAsync(0);
      readMock.mockResolvedValueOnce(snapshot([communityService("svc-new", "2".repeat(16))]));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readMock).toHaveBeenCalledTimes(4);
      expect(registry.getServiceRegistry().get("svc-new")).toBeDefined();
      expect(registry.communityServiceRepository("svc-old")).toBeUndefined();
      expect(registry.getServiceRegistryWarnings()).toEqual([]);
    },
  );

  it("fails a strict read instead of using the last reported services", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8787";
    readMock.mockResolvedValueOnce(snapshot([communityService("svc-one", "1".repeat(16))]));
    const registry = await loadRegistry();
    await registry.initServiceRegistry();

    readMock.mockRejectedValueOnce(new Error("unreachable"));
    await expect(registry.initServiceRegistry({ strict: true })).rejects.toThrow("unreachable");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the enabled set applied since startup when a retry reloads", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8787";
    readMock.mockRejectedValueOnce(new Error("unreachable"));
    const registry = await loadRegistry();
    await registry.initServiceRegistry();
    // A configuration apply moved the registry to what it applied.
    registry.getServiceRegistry().applyEnabledIds(new Set(["svc-one"]));

    readMock.mockResolvedValueOnce(snapshot([communityService("svc-one", "1".repeat(16))]));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(registry.getServiceRegistry().get("svc-one")).toMatchObject({ enabled: true });
    expect(registry.getServiceRegistryWarnings()).not.toEqual(
      expect.arrayContaining([expect.stringContaining("records unavailable")]),
    );
  });

  it("keeps the enabled set applied since startup when strict init reloads in a container", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8787";
    process.env.OPENMAPX_APPLIED_SERVICES = "api,postgis";
    readMock.mockResolvedValueOnce(snapshot([communityService("svc-one", "1".repeat(16))]));
    const registry = await loadRegistry();
    await registry.initServiceRegistry();
    expect(registry.getServiceRegistry().get("svc-one")).toMatchObject({ enabled: false });

    readMock.mockResolvedValueOnce(snapshot([communityService("svc-one", "1".repeat(16))]));
    await expect(registry.initServiceRegistry({ strict: true })).rejects.toThrow(
      "selection unavailable",
    );
    const directory = join(tmp, "infra", "docker", "state", "api", "selection");
    mkdirSync(directory, { recursive: true });
    const revisionId = `cfg1_${"d".repeat(43)}`;
    writeFileSync(
      join(directory, "applied.json"),
      JSON.stringify({
        revisionId,
        enabledServiceIds: ["api", "postgis", "svc-one"],
        osmQueryEngines: [],
      }),
    );
    writeFileSync(
      join(directory, "desired.json"),
      JSON.stringify({ revisionId, source: "file", roots: ["svc-one"] }),
    );
    // A configuration apply enables svc-one in memory while the container's
    // baked OPENMAPX_APPLIED_SERVICES still holds the boot-time selection.
    registry.getServiceRegistry().applyEnabledIds(new Set(["api", "postgis", "svc-one"]));
    expect(registry.getServiceRegistry().get("svc-one")).toMatchObject({ enabled: true });

    readMock.mockResolvedValueOnce(snapshot([communityService("svc-one", "1".repeat(16))]));
    await registry.initServiceRegistry({ strict: true });

    expect(registry.getServiceRegistry().get("svc-one")).toMatchObject({ enabled: true });
  });

  it("reads the updated on-disk selection on strict init when OPENMAPX_APPLIED_SERVICES is unset", async () => {
    process.env.OPS_AGENT_URL = "http://ops-agent:8787";
    delete process.env.OPENMAPX_APPLIED_SERVICES;
    const selectionPath = services.serviceSelectionPath(join(tmp, "infra", "docker"));
    mkdirSync(dirname(selectionPath), { recursive: true, mode: 0o700 });
    writeFileSync(selectionPath, JSON.stringify({ selected: ["svc-one"] }), {
      encoding: "utf-8",
      mode: 0o600,
    });

    const both = [
      communityService("svc-one", "1".repeat(16)),
      communityService("svc-two", "1".repeat(16)),
    ];
    readMock.mockResolvedValueOnce(snapshot(both));
    const registry = await loadRegistry();
    await registry.initServiceRegistry();
    expect(registry.getServiceRegistry().get("svc-one")).toMatchObject({ enabled: true });
    expect(registry.getServiceRegistry().get("svc-two")).toMatchObject({ enabled: false });

    // An in-process apply happens, then the host CLI updates the on-disk selection.
    registry.getServiceRegistry().applyEnabledIds(new Set(["svc-one"]));
    writeFileSync(selectionPath, JSON.stringify({ selected: ["svc-one", "svc-two"] }), {
      encoding: "utf-8",
      mode: 0o600,
    });

    readMock.mockResolvedValueOnce(snapshot(both));
    await registry.initServiceRegistry({ strict: true });

    expect(registry.getServiceRegistry().get("svc-one")).toMatchObject({ enabled: true });
    expect(registry.getServiceRegistry().get("svc-two")).toMatchObject({ enabled: true });
  });

  it("reads the agent's community records itself when no operations agent is configured", async () => {
    delete process.env.OPS_AGENT_URL;
    writeRecordedRepository(tmp, {
      extensionId: "local-ext",
      services: [
        { id: "svc-local", manifest: communityService("svc-local", "1".repeat(16)).manifest },
      ],
    });
    const registry = await loadRegistry();

    await registry.initServiceRegistry();

    expect(readMock).not.toHaveBeenCalled();
    expect(registry.getServiceRegistry().get("svc-local")).toMatchObject({
      isBuiltIn: false,
      extension: { id: "local-ext", approvedGrants: [] },
    });
  });
});

it("refuses a new extension owner at the same network address", async () => {
  process.env.OPS_AGENT_URL = "http://ops-agent:8787";
  process.env.OPENMAPX_ENABLED_SERVICES = "svc-one";
  const service = communityService("svc-one", "1".repeat(16));
  const pinned = {
    ...service,
    manifest: { ...service.manifest, container: { ...service.manifest.container, expose: [8888] } },
  };
  readMock
    .mockResolvedValueOnce(snapshot([pinned]))
    .mockResolvedValueOnce(snapshot([{ ...pinned, extensionId: "bundle-y" }]));
  const registry = await loadRegistry();
  await registry.initServiceRegistry();
  const loadedServices = structuredClone(registry.getServiceRegistry().list());
  const resolve = () =>
    registry
      .resolveRequiresForIntegration({
        manifestId: "example",
        requires: [{ service: "svc-one" }],
        loadedServices,
        bindings: new Map(),
      })
      .get("svc-one");
  expect(resolve()?.url).toMatch(/:8888$/);
  await registry.initServiceRegistry();
  expect(registry.getServiceRegistry().get("svc-one")?.extension?.id).toBe("bundle-y");
  expect(resolve()).toBeUndefined();
});
