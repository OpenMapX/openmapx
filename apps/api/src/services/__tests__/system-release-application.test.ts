import { itemAt } from "@openmapx/core/item-at";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const releaseId = "release-checked",
  expectedDigest = "a".repeat(64),
  actorId = "admin-1",
  jobId = "job-1",
  /** The generation current before the update. */
  G0 = `cfg1_${"g".repeat(43)}`,
  PREVIEW_LIFETIME_MS = 10 * 60_000;

// A small stand-in for the host: images arrive only through a pull, a started
// configuration change holds maintenance and stops services, and a registry
// outage fails any pull. The outcome a person sees is the host state afterwards.
const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
type ReleaseRecorded = {
  updateId: string | null;
  outcome: "committed" | "contained" | "rolled_back" | "partial" | "unknown";
  failedService: string | null;
  message: string | null;
  refusal?: string;
};
const host = {
  registryDown: false,
  imagesPresent: false,
  maintenance: false,
  runningRelease: "old",
  running: ["api", "data-manager", "ops-agent"],
  kinds: [] as string[],
  /** What the settled release maintenance recorded of the update. */
  release: null as ReleaseRecorded | null,
  /** The host's clock, which a backup advances by the time it takes. */
  clockMs: 0,
  backupMs: 60_000,
  previewAtMs: null as number | null,
  failing: new Set<string>(),
  /** The current configuration generation; null on a host without one. */
  generation: G0 as string | null,
  /** Fails the next pull as if the API stopped while it ran. */
  stopDuringPull: false,
};
function resetHost() {
  host.registryDown = false;
  host.imagesPresent = false;
  host.maintenance = false;
  host.runningRelease = "old";
  host.running = ["api", "data-manager", "ops-agent"];
  host.kinds = [];
  host.release = { updateId, outcome: "committed", failedService: null, message: null };
  host.clockMs = 0;
  host.backupMs = 60_000;
  host.previewAtMs = null;
  host.failing = new Set();
  host.generation = G0;
  host.stopDuringPull = false;
}
let current: JobContext | undefined;

const executeAdminOperation = vi.fn(
  async (_ctx: JobContext, operation: { kind: string }, _namespace: string) => {
    host.kinds.push(operation.kind);
    if (host.failing.has(operation.kind)) throw new Error(`${operation.kind} failed`);
    if (operation.kind === "release.inspect") return { currentReleaseId: "1.0.0" };
    if (operation.kind === "backup.create") {
      host.clockMs += host.backupMs;
      return { backupId: "pre-update" };
    }
    if (operation.kind === "release.images.pull") {
      if (host.registryDown) throw new Error("registry unavailable");
      if (host.stopDuringPull) {
        host.stopDuringPull = false;
        throw new Error("the API restarted");
      }
      host.imagesPresent = true;
      return { images: [{ image: "api", imageId: `sha256:${"d".repeat(64)}` }] };
    }
    throw new Error(`Unexpected operation ${operation.kind}`);
  },
);
// Applying the release enters maintenance and stops services. Without the
// images already on the host, the replacement has to pull them and fails during
// an outage with maintenance still held and services stopped.
const applyIntent = vi.fn(async () => {
  host.kinds.push("configurationMaintenance.prepare");
  host.maintenance = true;
  host.running = [];
  if (!host.imagesPresent) throw new Error("registry unavailable");
  host.runningRelease = releaseId;
  host.running = ["api", "data-manager", "ops-agent"];
  host.maintenance = false;
  // The release branch of the maintenance's apply checkpoints the helper's outcome.
  if (current && host.release)
    current.checkpointResult = { ...current.checkpointResult, _release: host.release };
  return { application: { outcome: "applied" } };
});
const previewConfiguration = vi.fn(async (input: { expectedCurrentRevisionId: string | null }) => {
  host.kinds.push("preview");
  host.previewAtMs = host.clockMs;
  return preview(input.expectedCurrentRevisionId);
});
const preview = (expectedCurrentRevisionId: string | null) => ({
  preview: {
    previewFingerprint: "f".repeat(64),
    expectedCurrentRevisionId,
    requiredConfirmation: {
      domain: false,
      dnsTls: false,
      oauth: false,
      passkeys: false,
      alternateLogin: false,
    },
  },
});

vi.mock("../../db", async () => {
  const { adminJob, user } = await import("../../db/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: async () =>
            table === adminJob
              ? [{ id: "job-1", type: "system.update", createdByUserId: actorId }]
              : table === user
                ? [{ id: actorId, role: "admin", banned: false }]
                : [],
        }),
      }),
    },
  };
});
vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [] }));
vi.mock("../admin-job-ops", () => ({ executeAdminJobOperation: executeAdminOperation }));
vi.mock("../admin-job-state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../admin-job-state")>()),
  jobOwnership: () => ({}),
}));
vi.mock("../administrative-configuration-writer-owner", () => ({
  withAdministrativeConfigurationJob: (_ctx: JobContext, run: () => Promise<unknown>) => run(),
  withAdministrativeConfigurationWriter: (_input: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("../platform-configuration-application", () => ({
  applyPlatformConfigurationIntent: applyIntent,
}));
vi.mock("../platform-configuration-view", () => ({
  inspectPlatformConfiguration: async () => ({ expectedCurrentRevisionId: host.generation }),
  previewPlatformConfiguration: previewConfiguration,
}));
// A stored preview expires ten minutes after it was made.
vi.mock("../platform-preview-store", () => ({
  readPlatformPreview: async () => {
    if (host.previewAtMs === null || host.clockMs - host.previewAtMs > PREVIEW_LIFETIME_MS)
      throw new Error("The preview expired");
    return { preview: { release: { releaseId, manifestDigest: "a" } } };
  },
}));
vi.mock("../platform-configuration-job", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform-configuration-job")>()),
  platformJobMatchesPreview: () => true,
}));
vi.mock("../prospective-configuration", () => ({
  resumeConfigurationCandidate: vi.fn(),
  retainedConfigurationIntegrationIds: vi.fn(),
}));
vi.mock("../trusted-config-outcome", () => ({
  completeTrustedConfigurationApply: () => true,
  parseTrustedConfigurationApplyOutcome: (value: unknown) => value,
}));

const { runGuardedSystemRelease } = await import("../system-release-application");
const { AdminJobFailure, JobObservationPending } = await import("../admin-job-failure");

function context(payload: Record<string, unknown> = {}): JobContext {
  current = {
    jobId: "job-1",
    jobType: "system.update",
    execution: {} as JobContext["execution"],
    payload: {
      operation: "apply",
      workflow: "guarded-release",
      releaseId,
      expectedDigest,
      ...payload,
    },
    signal: new AbortController().signal,
    log: vi.fn().mockResolvedValue(undefined),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn().mockResolvedValue(undefined),
  };
  return current;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetHost();
});

const run = (ctx: JobContext) => runGuardedSystemRelease(ctx);
const job = (payload: Record<string, unknown> = {}) => context(payload);
const agentCall = (kind: string) =>
  executeAdminOperation.mock.calls.find(([, operation]) => operation.kind === kind)?.[1];
/** The update's steps in order; reading the running release only names it. */
const order = () => host.kinds.filter((kind) => kind !== "release.inspect");
const backupTakes = (ms: number) => {
  host.backupMs = ms;
};
const agentFails = (kind: string) => {
  host.failing.add(kind);
};

describe("the update job's order: pull, backup, preview, prepare", () => {
  it("pulls and plans, backs up postgis labelled with the current generation, then previews and prepares", async () => {
    await run(job({ createBackup: true }));
    expect(agentCall("backup.create")).toEqual({
      kind: "backup.create",
      backupId: `pre-update-${jobId}`,
      scope: { serviceIds: ["postgis"] },
      labels: {
        "openmapx.purpose": "pre-update",
        "openmapx.job": jobId,
        "openmapx.targetRelease": releaseId,
        "openmapx.generation": G0,
      },
    });
    expect(order()).toEqual([
      "release.images.pull",
      "backup.create",
      "preview",
      "configurationMaintenance.prepare",
    ]);
    expect(previewConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ expectedCurrentRevisionId: G0 }),
    );
  });

  it("records the backup's generation before the backup and keeps it with the preview", async () => {
    const ctx = job({ createBackup: true });
    const checkpoint = vi.mocked(ctx.checkpoint);
    checkpoint.mockImplementation(async (result) => {
      if ((result._systemRelease as { previewFingerprint?: string }).previewFingerprint) return;
      expect(host.kinds).not.toContain("backup.create");
    });
    await run(ctx);
    expect(checkpoint.mock.calls.map(([result]) => result._systemRelease)).toEqual([
      {
        version: 1,
        actorId,
        operationKey: expect.any(String),
        backupGeneration: G0,
        fromRelease: "1.0.0",
      },
      expect.objectContaining({ backupGeneration: G0, expectedCurrentRevisionId: G0 }),
    ]);
  });

  it("resumes with the recorded generation and logs the admission's preflight once", async () => {
    const first = job({ preflightLog: ["The docker filesystem was not measured."] });
    first.checkpoint = vi.fn(async () => {
      throw new Error("the API restarted");
    });
    await expect(run(first)).rejects.toThrow("the API restarted");
    expect(first.log).toHaveBeenCalledWith("The docker filesystem was not measured.");
    const recorded = vi.mocked(first.checkpoint).mock.calls[0]?.[0];
    const resumed = job({ preflightLog: ["The docker filesystem was not measured."] });
    resumed.checkpointResult = recorded;
    resetHost();
    await run(resumed);
    expect(resumed.log).not.toHaveBeenCalledWith("The docker filesystem was not measured.");
    expect(agentCall("backup.create")).toMatchObject({
      labels: { "openmapx.generation": G0 },
    });
    expect(order()).toEqual([
      "release.images.pull",
      "backup.create",
      "preview",
      "configurationMaintenance.prepare",
    ]);
  });

  it("logs the admission's preflight once, after the pull, when the API restarts during the pull", async () => {
    const line = "The docker filesystem was not measured.";
    host.stopDuringPull = true;
    const first = job({ preflightLog: [line] });
    await expect(run(first)).rejects.toThrow("the API restarted");
    expect(first.log).not.toHaveBeenCalledWith(line);
    expect(first.checkpoint).not.toHaveBeenCalled();
    const resumed = job({ preflightLog: [line] });
    await run(resumed);
    expect(vi.mocked(resumed.log).mock.calls.filter(([logged]) => logged === line)).toHaveLength(1);
  });

  it("refuses before the backup when the instance has no current generation", async () => {
    host.generation = null;
    const ctx = job({ createBackup: true });
    const failure = await run(ctx).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AdminJobFailure);
    expect((failure as Error).message).toBe(
      "The instance has no current configuration generation to update from",
    );
    expect(order()).toEqual(["release.images.pull"]);
    expect(previewConfiguration).not.toHaveBeenCalled();
    expect(applyIntent).not.toHaveBeenCalled();
  });

  it("still applies when the backup takes longer than the preview's ten-minute lifetime", async () => {
    backupTakes(15 * 60_000);
    await expect(run(job({ createBackup: true }))).resolves.toBeDefined();
  });

  it("takes no backup when declined", async () => {
    await run(job({ createBackup: false }));
    expect(agentCall("backup.create")).toBeUndefined();
    expect(order()).toEqual(["release.images.pull", "preview", "configurationMaintenance.prepare"]);
  });

  it("fails before the backup when release.images.pull fails", async () => {
    agentFails("release.images.pull");
    await expect(run(job({ createBackup: true }))).rejects.toThrow();
    expect(agentCall("backup.create")).toBeUndefined();
  });

  it("stops before prepare when the pre-update backup fails", async () => {
    agentFails("backup.create");
    await expect(run(job({ createBackup: true }))).rejects.toThrow();
    expect(agentCall("configurationMaintenance.prepare")).toBeUndefined();
    expect(previewConfiguration).not.toHaveBeenCalled();
    expect(applyIntent).not.toHaveBeenCalled();
  });
});

describe("guarded release image acquisition", () => {
  it("pulls the checked release images before the backup, any preview or maintenance", async () => {
    await runGuardedSystemRelease(context());

    const pull = executeAdminOperation.mock.calls.find(
      ([, operation]) => operation.kind === "release.images.pull",
    );
    expect(pull?.[1]).toEqual({
      kind: "release.images.pull",
      releaseId,
      manifestDigest: expectedDigest,
    });
    expect(pull?.[2]).toBe("admin-job.release.images");
    expect(previewConfiguration.mock.invocationCallOrder[0]).toBeGreaterThan(
      itemAt(executeAdminOperation.mock.invocationCallOrder, 0),
    );
    expect(host.runningRelease).toBe(releaseId);
  });

  it("a failed pre-pull ends the job and never sends configurationMaintenance.prepare", async () => {
    host.registryDown = true;

    await expect(runGuardedSystemRelease(context())).rejects.toThrow("registry unavailable");

    expect(host.kinds).toEqual(["release.images.pull"]);
    expect(previewConfiguration).not.toHaveBeenCalled();
    expect(applyIntent).not.toHaveBeenCalled();
  });

  it("services keep running on the old release during a registry outage", async () => {
    host.registryDown = true;

    await expect(runGuardedSystemRelease(context())).rejects.toThrow();

    expect(host.maintenance).toBe(false);
    expect(host.runningRelease).toBe("old");
    expect(host.running).toEqual(["api", "data-manager", "ops-agent"]);
  });
});

describe("the release helper's outcome", () => {
  it("ends the job with the update and its committed outcome", async () => {
    await expect(runGuardedSystemRelease(context())).resolves.toEqual({
      operation: "apply",
      updateId,
      outcome: "committed",
    });
  });

  it.each([
    ["contained", "The update did not change any service: no space left. 1.0.0 is still running."],
    ["rolled_back", "The update failed at api; 1.0.0 was restored automatically."],
    [
      "partial",
      "The update stopped after the database migration. Finish it, or return to 1.0.0 with the backup pre-update-job-1.",
    ],
    ["unknown", "Run `openmapx update status` on the host"],
  ] as const)(
    "fails the job for %s with the banner and the update's outcome",
    async (outcome, text) => {
      host.release = { updateId, outcome, failedService: "api", message: "no space left" };
      const failure = await runGuardedSystemRelease(context()).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(text);
      expect(failure).toMatchObject({ result: { operation: "apply", updateId, outcome } });
    },
  );

  it("names no backup to return to when the update declined one", async () => {
    host.release = { updateId, outcome: "partial", failedService: "api", message: null };
    await expect(runGuardedSystemRelease(context({ createBackup: false }))).rejects.toThrow(
      "The update stopped after the database migration. Finish it.",
    );
  });

  it("reports a refused launch as contained, without an update", async () => {
    host.release = { updateId: null, outcome: "contained", failedService: null, message: null };
    await expect(runGuardedSystemRelease(context())).rejects.toMatchObject({
      result: { operation: "apply", updateId: null, outcome: "contained" },
    });
  });

  it("shows the refusal's own message for a launch refused before it started", async () => {
    const refusal = "1.1.0 cannot be applied by the running release's updater.";
    host.release = {
      updateId: null,
      outcome: "contained",
      failedService: null,
      message: null,
      refusal,
    };
    const failure = await runGuardedSystemRelease(context()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AdminJobFailure);
    expect((failure as Error).message).toBe(refusal);
    expect(failure).toMatchObject({ result: { updateId: null, outcome: "contained" } });
  });

  it("names no previous release when it cannot be read, and still applies the update", async () => {
    executeAdminOperation.mockImplementationOnce(async (_ctx, operation) => {
      host.kinds.push(operation.kind);
      host.imagesPresent = true;
      return { images: [] };
    });
    executeAdminOperation.mockImplementationOnce(async () => {
      throw new Error("agent busy");
    });
    host.release = { updateId, outcome: "rolled_back", failedService: "api", message: null };
    await expect(runGuardedSystemRelease(context())).rejects.toThrow(
      "The update failed at api; the previous release was restored automatically.",
    );
    expect(host.kinds).toContain("configurationMaintenance.prepare");
  });

  it("fails as needing recovery when the recorded outcome cannot be read", async () => {
    host.release = { updateId: "not-an-id", outcome: "committed" } as unknown as ReleaseRecorded;
    await expect(runGuardedSystemRelease(context())).rejects.toBeInstanceOf(JobObservationPending);
    await expect(runGuardedSystemRelease(context())).rejects.toMatchObject({
      reason: "recovery_required",
    });
  });
});
