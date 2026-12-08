import { itemAt } from "@openmapx/core/item-at";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const releaseId = "release-checked",
  expectedDigest = "a".repeat(64),
  actorId = "admin-1";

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
};
function resetHost() {
  host.registryDown = false;
  host.imagesPresent = false;
  host.maintenance = false;
  host.runningRelease = "old";
  host.running = ["api", "data-manager", "ops-agent"];
  host.kinds = [];
  host.release = { updateId, outcome: "committed", failedService: null, message: null };
}
let current: JobContext | undefined;

const executeAdminOperation = vi.fn(
  async (_ctx: JobContext, operation: { kind: string }, _namespace: string) => {
    host.kinds.push(operation.kind);
    if (operation.kind === "release.inspect") return { currentReleaseId: "1.0.0" };
    if (operation.kind === "backup.create") return { backupId: "pre-update" };
    if (operation.kind === "release.images.pull") {
      if (host.registryDown) throw new Error("registry unavailable");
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
const previewConfiguration = vi.fn(async () => ({
  preview: {
    previewFingerprint: "f".repeat(64),
    expectedCurrentRevisionId: null,
    requiredConfirmation: {
      domain: false,
      dnsTls: false,
      oauth: false,
      passkeys: false,
      alternateLogin: false,
    },
  },
}));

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
  inspectPlatformConfiguration: async () => ({ expectedCurrentRevisionId: null }),
  previewPlatformConfiguration: previewConfiguration,
}));
vi.mock("../platform-preview-store", () => ({
  readPlatformPreview: async () => ({ preview: { release: { releaseId, manifestDigest: "a" } } }),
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

describe("guarded release image acquisition", () => {
  it("pulls the checked release images after the backup and before any preview or maintenance", async () => {
    await runGuardedSystemRelease(context());

    expect(host.kinds).toEqual([
      "backup.create",
      "release.images.pull",
      "release.inspect",
      "configurationMaintenance.prepare",
    ]);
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
      itemAt(executeAdminOperation.mock.invocationCallOrder, 1),
    );
    expect(host.runningRelease).toBe(releaseId);
  });

  it("pulls the images even when the backup is skipped", async () => {
    await runGuardedSystemRelease(context({ createBackup: false }));
    expect(host.kinds).toEqual([
      "release.images.pull",
      "release.inspect",
      "configurationMaintenance.prepare",
    ]);
  });

  it("a failed pre-pull ends the job and never sends configurationMaintenance.prepare", async () => {
    host.registryDown = true;

    await expect(runGuardedSystemRelease(context())).rejects.toThrow("registry unavailable");

    expect(host.kinds).toEqual(["backup.create", "release.images.pull"]);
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
      return { backupId: "pre-update" };
    });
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
