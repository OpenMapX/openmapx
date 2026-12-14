import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner.js";

// The authority module reaches `integration-routes` and therefore Better Auth,
// which asserts on this at import time.
process.env.BETTER_AUTH_SECRET ||= "admin-ops-authority-test-stub-secret";

const dockerComposeAction = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
const prepareServiceGeneration = vi.fn();
const registryGet = vi.fn();
const executeAdminJobOperation = vi.fn().mockResolvedValue({ changed: true });

vi.mock("../admin-job-ops.js", () => ({
  executeAdminJobOperation: (...args: unknown[]) => executeAdminJobOperation(...args),
}));
vi.mock("../../utils/docker-compose.js", () => ({
  dockerComposeAction: (...args: unknown[]) => dockerComposeAction(...args),
  dockerStatus: vi.fn(),
}));
vi.mock("../trusted-config-operations.js", () => ({
  applyTrustedConfiguration: vi.fn(),
}));
vi.mock("../ops-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../ops-client.js")>()),
  createApiOpsClient: () => ({}),
}));
vi.mock("../service-preparation", () => ({
  prepareServiceGeneration: (...args: unknown[]) => prepareServiceGeneration(...args),
}));
vi.mock("../service-registry.js", () => ({
  getServiceRegistry: () => ({ get: registryGet }),
}));
const watchdogRestartStillWanted = vi.fn();
vi.mock("../operations-watchdog", () => ({
  watchdogRestartStillWanted: (...args: unknown[]) => watchdogRestartStillWanted(...args),
}));

let serviceApply: typeof import("../admin-ops.js").serviceApply;
let serviceRestart: typeof import("../admin-ops.js").serviceRestart;
let serviceStart: typeof import("../admin-ops.js").serviceStart;
let serviceStop: typeof import("../admin-ops.js").serviceStop;

beforeAll(async () => {
  ({ serviceApply, serviceRestart, serviceStart, serviceStop } = await import("../admin-ops.js"));
});

beforeEach(() => {
  vi.clearAllMocks();
  executeAdminJobOperation.mockResolvedValue({ changed: true });
  dockerComposeAction.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  prepareServiceGeneration.mockResolvedValue({ revisionId: `cfg1_${"r".repeat(43)}` });
});

function context(): JobContext {
  return {
    jobId: "job-123",
    payload: {},
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn().mockResolvedValue(undefined),
  };
}

describe("admin service authority split", () => {
  it("keeps enabled built-ins on typed ops-agent lifecycle", async () => {
    registryGet.mockReturnValue({ manifest: { id: "motis" }, enabled: true, isBuiltIn: true });
    await serviceStop("motis", context());
    expect(executeAdminJobOperation).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: "job-123" }),
      { kind: "service.stop", serviceId: "motis" },
      "admin-job.service.stop",
      { durableIdentity: "motis" },
    );
    expect(dockerComposeAction).not.toHaveBeenCalled();
  });

  it("routes enabled community lifecycle through the same typed operation", async () => {
    registryGet.mockReturnValue({
      manifest: { id: "community-weather" },
      enabled: true,
      isBuiltIn: false,
    });
    const ctx = context();
    await serviceRestart("community-weather", ctx);
    // No direct-Docker adapter remains: the agent authorizes the community id
    // against its own trusted selection.
    expect(executeAdminJobOperation).toHaveBeenCalledWith(
      ctx,
      { kind: "service.restart", serviceId: "community-weather" },
      "admin-job.service.restart",
      { durableIdentity: "community-weather" },
    );
    expect(ctx.checkpoint).toHaveBeenCalledBefore(executeAdminJobOperation);
    expect(dockerComposeAction).not.toHaveBeenCalled();
  });

  it("forwards the installing owner only for the forward start, never for a rollback retry", async () => {
    registryGet.mockReturnValue({ manifest: { id: "map-cache" }, enabled: true, isBuiltIn: false });
    const ctx = context();
    ctx.jobType = "extension.install";
    await serviceStart("map-cache", ctx, { installingExtensionId: "maps" });
    expect(executeAdminJobOperation).toHaveBeenLastCalledWith(
      ctx,
      expect.objectContaining({ kind: "service.start" }),
      "admin-job.service.start",
      { durableIdentity: "map-cache", installingExtensionId: "maps" },
    );
    await serviceStart("map-cache", ctx, "extension-restore", 2);
    expect(executeAdminJobOperation).toHaveBeenLastCalledWith(
      ctx,
      expect.objectContaining({ kind: "service.start" }),
      "admin-job.extension.restore",
      { durableIdentity: "map-cache:retry-2" },
    );
  });

  it("passes disabled known-service Stop to agent ownership policy but still denies Restart", async () => {
    registryGet.mockReturnValue({
      manifest: { id: "community-weather" },
      enabled: false,
      isBuiltIn: false,
    });
    await serviceStop("community-weather", context());
    expect(executeAdminJobOperation).toHaveBeenCalledWith(
      expect.anything(),
      { kind: "service.stop", serviceId: "community-weather" },
      "admin-job.service.stop",
      { durableIdentity: "community-weather" },
    );
    executeAdminJobOperation.mockClear();
    await expect(serviceRestart("community-weather", context())).rejects.toThrow("is disabled");
    expect(dockerComposeAction).not.toHaveBeenCalled();
    expect(executeAdminJobOperation).not.toHaveBeenCalled();
  });

  it("skips a queued watchdog restart that is no longer wanted, and asks only for the watchdog's", async () => {
    registryGet.mockReturnValue({ manifest: { id: "photon" }, enabled: true, isBuiltIn: true });
    const watchdogJob = () => ({
      ...context(),
      payload: { service: "photon", initiator: "watchdog" },
    });

    watchdogRestartStillWanted.mockResolvedValue(false);
    const skipped = watchdogJob();
    await expect(serviceRestart("photon", skipped)).resolves.toEqual({
      service: "photon",
      action: "restart",
      skipped: true,
    });
    expect(watchdogRestartStillWanted).toHaveBeenCalledWith("photon", skipped);
    expect(executeAdminJobOperation).not.toHaveBeenCalled();
    expect(skipped.log).toHaveBeenCalledWith(
      "photon was skipped because the watchdog could not confirm restart eligibility.",
    );

    watchdogRestartStillWanted.mockResolvedValue(true);
    await expect(serviceRestart("photon", watchdogJob())).resolves.toEqual({
      service: "photon",
      action: "restart",
    });
    expect(executeAdminJobOperation).toHaveBeenCalledTimes(1);

    watchdogRestartStillWanted.mockClear();
    await serviceRestart("photon", context());
    expect(watchdogRestartStillWanted).not.toHaveBeenCalled();
    expect(executeAdminJobOperation).toHaveBeenCalledTimes(2);
  });

  it("denies unknown services before any operation is submitted", async () => {
    registryGet.mockReturnValue(undefined);
    await expect(serviceRestart("ghost", context())).rejects.toThrow("Unknown service");
    expect(executeAdminJobOperation).not.toHaveBeenCalled();
    expect(dockerComposeAction).not.toHaveBeenCalled();
  });

  it("maps all four lifecycle effects onto their typed kinds under the legacy namespaces", async () => {
    registryGet.mockReturnValue({ manifest: { id: "redis" }, enabled: true, isBuiltIn: true });
    const cases = [
      { run: serviceStart, kind: "service.start", namespace: "admin-job.service.start" },
      { run: serviceApply, kind: "service.recreate", namespace: "admin-job.service.recreate" },
      { run: serviceStop, kind: "service.stop", namespace: "admin-job.service.stop" },
      { run: serviceRestart, kind: "service.restart", namespace: "admin-job.service.restart" },
    ] as const;
    for (const { run, kind, namespace } of cases) {
      executeAdminJobOperation.mockClear();
      const ctx = context();
      await run("redis", ctx);
      expect(executeAdminJobOperation).toHaveBeenCalledOnce();
      expect(executeAdminJobOperation).toHaveBeenCalledWith(
        ctx,
        {
          kind,
          serviceId: "redis",
          ...(["service.start", "service.recreate"].includes(kind)
            ? { expectedConfigurationRevisionId: `cfg1_${"r".repeat(43)}` }
            : {}),
        },
        namespace,
        { durableIdentity: "redis" },
      );
    }
  });

  it("awaits generation preparation before start and apply lifecycle effects", async () => {
    registryGet.mockReturnValue({ manifest: { id: "redis" }, enabled: true, isBuiltIn: true });
    for (const run of [serviceStart, serviceApply]) {
      prepareServiceGeneration.mockClear();
      executeAdminJobOperation.mockClear();
      const gate = Promise.withResolvers<void>();
      prepareServiceGeneration.mockImplementationOnce(async () => {
        await gate.promise;
        return { revisionId: `cfg1_${"r".repeat(43)}` };
      });
      const pending = run("redis", context());
      const settled = Promise.allSettled([pending]);
      try {
        await vi.waitFor(() => expect(prepareServiceGeneration).toHaveBeenCalledOnce());
        expect(executeAdminJobOperation).not.toHaveBeenCalled();
        gate.resolve();
        await pending;
        expect(executeAdminJobOperation).toHaveBeenCalledOnce();
      } finally {
        gate.resolve();
        await settled;
      }
    }
  });

  it.each([
    { run: () => serviceStop, label: "stop", failure: "docker compose stop exited with 1" },
    {
      run: () => serviceRestart,
      label: "restart",
      failure: "docker compose restart exited with 1",
    },
    { run: () => serviceStart, label: "start", failure: "docker compose up exited with 1" },
    {
      run: () => serviceApply,
      label: "apply",
      failure: "docker compose up --force-recreate exited with 1",
    },
  ])("propagates the $label failure without claiming successful completion", async ({ run }) => {
    registryGet.mockReturnValue({ manifest: { id: "redis" }, enabled: true, isBuiltIn: true });
    executeAdminJobOperation.mockRejectedValue(new Error("raw agent detail"));
    const ctx = context();

    const error = await run()("redis", ctx).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toEqual(new Error("raw agent detail"));
    expect(ctx.log).not.toHaveBeenCalledWith(
      expect.stringMatching(/ (started|stopped|restarted)\.$/),
    );
    expect(ctx.log).not.toHaveBeenCalledWith(expect.stringContaining("configuration applied"));
  });
});
