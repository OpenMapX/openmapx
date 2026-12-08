import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const actorId = "admin-1",
  G1 = `cfg1_${"g".repeat(43)}`,
  updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";

type Drift = "current" | "definition" | "image" | "missing";
type Hardlinks = "unchanged" | "applied" | "failed" | null;
/** A small stand-in for the agent: the containers' drift, the newest update and its data links. */
const host = {
  services: [] as Array<{ serviceId: string; state: string; drift?: Drift; containerId?: string }>,
  /** What `release.status` reports; null when no update is recorded. */
  release: null as null | { outcome: string | null; hardlinks?: Hardlinks; open?: boolean },
  /** The data links a committed maintenance leaves on the update's record. */
  linksAfterMaintenance: "applied" as Hardlinks,
  /** What the maintenance recreated, as the apply records it; unset records nothing. */
  recreated: undefined as string[] | undefined,
  kinds: [] as string[],
};
/** The job the apply records its outcome on. */
let running: JobContext | undefined;
const executeAdminOperation = vi.fn(
  async (_ctx: JobContext, operation: { kind: string }, _namespace: string) => {
    host.kinds.push(operation.kind);
    if (operation.kind === "services.inspect")
      return {
        services: host.services.map((service) => ({
          ...service,
          actions: {},
        })),
      };
    throw new Error(`Unexpected operation ${operation.kind}`);
  },
);
const readReleaseStatus = vi.fn(async () => {
  host.kinds.push("release.status");
  const release = host.release;
  if (!release) return { update: null, progress: null, open: false };
  return {
    update: { updateId, from: { releaseId: "1.0.0" }, to: { releaseId: "1.1.0" } },
    progress: { updateId, attemptId: updateId, outcome: release.outcome },
    open: release.open ?? false,
    ...(release.hardlinks === undefined ? {} : { hardlinks: release.hardlinks }),
  };
});
const applyIntent = vi.fn(async (_input: unknown) => {
  host.kinds.push("configurationMaintenance.prepare");
  if (host.release && host.release.hardlinks !== undefined)
    host.release.hardlinks =
      host.release.hardlinks === "applied" || host.release.hardlinks === "unchanged"
        ? host.release.hardlinks
        : host.linksAfterMaintenance;
  if (host.recreated && running)
    await running.checkpoint({ ...running.checkpointResult, _convergeRecreated: host.recreated });
  return { application: { outcome: "committed" } };
});
const previewConfiguration = vi.fn(async (input: { expectedCurrentRevisionId: string | null }) => {
  host.kinds.push("preview");
  return {
    preview: {
      previewFingerprint: "f".repeat(64),
      expectedCurrentRevisionId: input.expectedCurrentRevisionId,
      requiredConfirmation: {
        domain: false,
        dnsTls: false,
        oauth: false,
        passkeys: false,
        alternateLogin: false,
      },
    },
  };
});
const complete = vi.fn((_value: unknown) => true);

vi.mock("../../db", async () => {
  const { adminJob, user } = await import("../../db/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: async () =>
            table === adminJob
              ? [
                  {
                    id: "job-1",
                    type: "system.converge",
                    createdByUserId: actorId,
                    payload: { actorId },
                  },
                ]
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
vi.mock("../release-status", () => ({ readReleaseStatus }));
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
  inspectPlatformConfiguration: async () => ({ expectedCurrentRevisionId: G1 }),
  previewPlatformConfiguration: previewConfiguration,
}));
vi.mock("../platform-preview-store", () => ({
  readPlatformPreview: async () => ({ preview: {} }),
}));
vi.mock("../prospective-configuration", () => ({
  resumeConfigurationCandidate: vi.fn(),
  retainedConfigurationIntegrationIds: vi.fn(),
}));
vi.mock("../trusted-config-outcome", () => ({
  completeTrustedConfigurationApply: complete,
  parseTrustedConfigurationApplyOutcome: (value: unknown) => value,
}));

const { handleSystemConvergeJob } = await import("../system-converge");
const { AdminJobFailure } = await import("../admin-job-failure");

let logged: string[];
function context(checkpointResult: Record<string, unknown> | null = null): JobContext {
  logged = [];
  const ctx: JobContext = {
    jobId: "job-1",
    jobType: "system.converge",
    execution: {} as JobContext["execution"],
    payload: { actorId },
    signal: new AbortController().signal,
    log: vi.fn(async (line: string) => {
      logged.push(line);
    }),
    setProgress: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn(async (result: Record<string, unknown>) => {
      ctx.checkpointResult = result;
    }),
    checkpointResult,
  };
  running = ctx;
  return ctx;
}

/** The host's services by drift; `stopped` and `restarting` are drifted containers in that state. */
function drift(byService: Record<string, Drift | "stopped" | "restarting">, unread: string[] = []) {
  host.services = [
    ...Object.entries(byService).map(([serviceId, value]) =>
      value === "stopped" || value === "restarting"
        ? { serviceId, state: value, drift: "definition" as const }
        : {
            serviceId,
            state: value === "missing" ? "stopped" : "running",
            drift: value,
          },
    ),
    ...unread.map((serviceId) => ({ serviceId, state: "running", containerId: "c".repeat(64) })),
    // A registered service the generation does not enable, without a container.
    { serviceId: "disabled-extra", state: "stopped" },
  ];
}
const runConverge = (ctx: JobContext = context()) => handleSystemConvergeJob(ctx);
const agentCall = (kind: string) => host.kinds.find((value) => value === kind);

beforeEach(() => {
  vi.clearAllMocks();
  host.services = [];
  host.release = null;
  host.linksAfterMaintenance = "applied";
  host.recreated = undefined;
  host.kinds = [];
  complete.mockImplementation(() => true);
});

describe("converging drifted services", () => {
  it("ends without a maintenance when nothing is drifted", async () => {
    drift({});
    await expect(runConverge()).resolves.toEqual({ converged: [] });
    expect(agentCall("configurationMaintenance.prepare")).toBeUndefined();
    expect(agentCall("preview")).toBeUndefined();
  });

  it("ends without a maintenance when every service is current and no data links are owed", async () => {
    drift({ api: "current", martin: "current" });
    host.release = { outcome: "committed", hardlinks: "applied" };
    await expect(runConverge()).resolves.toEqual({ converged: [] });
    expect(agentCall("configurationMaintenance.prepare")).toBeUndefined();
  });

  it("applies the current configuration without changes for the drifted services", async () => {
    drift({ martin: "definition", api: "image", web: "current" });
    const ctx = context();
    await expect(runConverge(ctx)).resolves.toEqual({ converged: ["api", "martin"] });
    expect(previewConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId,
        expectedCurrentRevisionId: G1,
        changes: { version: 1 },
      }),
    );
    expect(previewConfiguration.mock.calls[0]?.[0]).not.toHaveProperty("release");
    expect(host.kinds).toEqual([
      "services.inspect",
      "release.status",
      "preview",
      "configurationMaintenance.prepare",
    ]);
    expect(logged).toContain("Drifted services to recreate: api, martin");
    expect(ctx.setProgress).toHaveBeenLastCalledWith(100);
  });

  it("lists, without starting or recreating them, missing, stopped and unread services", async () => {
    drift({ martin: "definition", pelias: "missing", valhalla: "stopped" }, ["osrm"]);
    await expect(runConverge()).resolves.toEqual({
      converged: ["martin"],
      leftAlone: [
        { id: "osrm", reason: "unread" },
        { id: "pelias", reason: "no-container" },
        { id: "valhalla", reason: "stopped" },
      ],
    });
    expect(logged).toEqual(
      expect.arrayContaining([
        "Drifted services to recreate: martin",
        "pelias: not started, because it has no container",
        "valhalla: not started, because its container is stopped",
        "osrm: not recreated, because its drift could not be read",
      ]),
    );
    expect(logged.join("\n")).not.toContain("disabled-extra");
  });

  it("recreates a crash-looping service, and leaves a protected one that does not run alone", async () => {
    drift({ martin: "restarting", api: "restarting" });
    await expect(runConverge()).resolves.toEqual({
      converged: ["martin"],
      leftAlone: [{ id: "api", reason: "not-running" }],
    });
    expect(logged).toEqual(
      expect.arrayContaining([
        "Drifted services to recreate: martin",
        "api: not recreated, because it is replaced only while its container runs",
      ]),
    );
    expect(logged.join("\n")).not.toContain("stopped");
  });

  it("runs no maintenance when the only drifted services are left alone, and says so", async () => {
    drift({ pelias: "missing", valhalla: "stopped" });
    await expect(runConverge()).resolves.toEqual({
      converged: [],
      leftAlone: [
        { id: "pelias", reason: "no-container" },
        { id: "valhalla", reason: "stopped" },
      ],
    });
    expect(agentCall("configurationMaintenance.prepare")).toBeUndefined();
    expect(logged).toContain("No drifted service to recreate");
  });

  it("leaves a drifted data-manager to a converge of its own while other services drift", async () => {
    drift({ "data-manager": "definition", martin: "image" });
    await expect(runConverge()).resolves.toEqual({
      converged: ["martin"],
      deferred: [{ id: "data-manager", reason: "coordinator" }],
    });
    expect(logged).toContain(
      "data-manager: recreated by a later converge, once no other service drifts",
    );
  });

  it("reports the services the agent's maintenance recreated, not its own reading", async () => {
    drift({ martin: "definition", api: "image" });
    host.recreated = ["martin"];
    await expect(runConverge()).resolves.toEqual({ converged: ["martin"] });
    expect(logged).toContain("Drifted services to recreate: api, martin");
  });

  it("does not take a drift reading again when it runs again after a restart", async () => {
    drift({ martin: "definition" });
    const ctx = context();
    await runConverge(ctx);
    host.kinds = [];
    drift({});
    await expect(runConverge(context(ctx.checkpointResult ?? null))).resolves.toEqual({
      converged: ["martin"],
    });
    expect(host.kinds).toEqual(["configurationMaintenance.prepare"]);
  });

  it("resumes a checkpoint that names a reason a later release added", async () => {
    drift({ martin: "definition", valhalla: "stopped" });
    const ctx = context();
    await runConverge(ctx);
    const saved = ctx.checkpointResult?._systemConverge as { leftAlone: unknown[] };
    const later = {
      ...ctx.checkpointResult,
      _systemConverge: { ...saved, leftAlone: [{ id: "valhalla", reason: "a-later-reason" }] },
    };
    await expect(runConverge(context(later))).resolves.toEqual({
      converged: ["martin"],
      leftAlone: [{ id: "valhalla", reason: "a-later-reason" }],
    });
    const unbounded = {
      ...ctx.checkpointResult,
      _systemConverge: { ...saved, leftAlone: [{ id: "valhalla", reason: "r".repeat(65) }] },
    };
    await expect(runConverge(context(unbounded))).rejects.toThrow();
  });

  it("fails when the maintenance did not apply completely", async () => {
    drift({ martin: "definition" });
    complete.mockImplementation(() => false);
    await expect(runConverge()).rejects.toBeInstanceOf(AdminJobFailure);
  });
});

describe("the data links an update still owes", () => {
  it("applies them for a committed update whose links failed, even when nothing is drifted", async () => {
    drift({ api: "current" });
    host.release = { outcome: "committed", hardlinks: "failed" };
    await expect(runConverge()).resolves.toEqual({ converged: [], links: "applied" });
    expect(agentCall("configurationMaintenance.prepare")).toBeDefined();
    expect(logged).toContain("The newest update's data links are owed; this converge applies them");
  });

  it("applies them after a host finish committed a partial update", async () => {
    drift({ martin: "image" });
    host.release = { outcome: "committed", hardlinks: null };
    host.linksAfterMaintenance = "unchanged";
    await expect(runConverge()).resolves.toEqual({ converged: ["martin"], links: "unchanged" });
  });

  it("fails when the owed links could not be applied", async () => {
    drift({});
    host.release = { outcome: "committed", hardlinks: "failed" };
    host.linksAfterMaintenance = "failed";
    const failure = await runConverge().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AdminJobFailure);
    expect(failure).toMatchObject({ result: { converged: [], links: "failed" } });
  });

  it("owes none for a reverted update, or while an update is open", async () => {
    drift({});
    host.release = { outcome: "reverted", hardlinks: null };
    await expect(runConverge()).resolves.toEqual({ converged: [] });
    host.release = { outcome: "committed", hardlinks: null, open: true };
    await expect(runConverge()).resolves.toEqual({ converged: [] });
    expect(agentCall("configurationMaintenance.prepare")).toBeUndefined();
  });

  it("says it could not read them when the agent does not report the update", async () => {
    drift({});
    readReleaseStatus.mockResolvedValueOnce({ unavailable: true } as never);
    await expect(runConverge()).resolves.toEqual({ converged: [], links: "unknown" });
    expect(logged).toContain(
      "Whether the newest update's data links are owed could not be read; they are not applied",
    );
  });

  it("says it could not read them when the update's maintenance record cannot be read", async () => {
    drift({ martin: "image" });
    host.release = { outcome: "committed" };
    await expect(runConverge()).resolves.toEqual({ converged: ["martin"], links: "unknown" });
    expect(logged).toContain(
      "Whether the newest update's data links are owed could not be read; they are not applied",
    );
    expect(logged).not.toContain(
      "The newest update's data links are owed; this converge applies them",
    );
  });

  it("does not report owed links as applied when their record cannot be read afterwards", async () => {
    drift({});
    host.release = { outcome: "committed", hardlinks: "failed" };
    readReleaseStatus.mockImplementationOnce(async () => {
      host.kinds.push("release.status");
      return {
        update: { updateId, from: { releaseId: "1.0.0" }, to: { releaseId: "1.1.0" } },
        progress: { updateId, attemptId: updateId, outcome: "committed" },
        open: false,
        hardlinks: "failed",
      };
    });
    readReleaseStatus.mockResolvedValueOnce({ unavailable: true } as never);
    await expect(runConverge()).resolves.toEqual({ converged: [], links: "unknown" });
  });
});
