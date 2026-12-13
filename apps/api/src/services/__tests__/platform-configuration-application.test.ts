import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const executeAdminOperation = vi.fn();
const writer = vi.fn(async (_input: unknown, run: () => Promise<unknown>) => run());

vi.mock("../../integration-host", () => ({ getAllIntegrations: () => [] }));
vi.mock("../admin-job-ops", () => ({ executeAdminJobOperation: executeAdminOperation }));
vi.mock("../administrative-configuration-writer-owner", () => ({
  currentAdministrativeConfigurationWriter: () => ({
    actorId: "admin-1",
    operationKey: "opk1_aaaaaaaaaaaaaaaaaaaa",
  }),
  withAdministrativeConfigurationJob: (_ctx: JobContext, run: () => Promise<unknown>) => run(),
  withAdministrativeConfigurationWriter: writer,
}));
vi.mock("../configuration-commit-participant", () => ({
  withConfigurationCommitParticipant: vi.fn(),
}));
vi.mock("../platform-configuration-participant", () => ({
  platformConfigurationParticipation: vi.fn(),
  preparePlatformConfigurationChange: async () => {
    throw new Error("stop after maintenance began");
  },
}));
vi.mock("../prospective-configuration", () => ({
  persistAndApplyProspectiveConfiguration: vi.fn(),
  prepareProspectiveConfiguration: vi.fn(),
}));
const { runPlatformConfigurationChange } = await import("../platform-configuration-application");
const input = {
  actorId: "admin-1",
  operationKey: "opk1_aaaaaaaaaaaaaaaaaaaa",
  previewFingerprint: "f".repeat(64),
  expectedCurrentRevisionId: null,
  confirmations: {
    domain: false,
    dnsTls: false,
    oauth: false,
    passkeys: false,
    alternateLogin: false,
  },
};
const context = (protocol?: JobContext["protocol"]): JobContext => ({
  jobId: "job-1",
  payload: {},
  signal: new AbortController().signal,
  log: vi.fn().mockResolvedValue(undefined),
  setProgress: vi.fn().mockResolvedValue(undefined),
  checkpoint: vi.fn().mockResolvedValue(undefined),
  ...(protocol ? { protocol } : {}),
});
beforeEach(() => {
  vi.clearAllMocks();
});

describe("platform configuration changes", () => {
  it.each(["new", "resumed"] as const)(
    "enters configuration maintenance directly for a %s change",
    async (mode) => {
      const ctx =
        mode === "new"
          ? context()
          : context({
              candidate: {
                operationKey: input.operationKey,
                phase: "candidate_prepared",
              } as NonNullable<JobContext["protocol"]>["candidate"],
            });
      await expect(runPlatformConfigurationChange(ctx, input)).rejects.toThrow(
        "stop after maintenance began",
      );
      expect(writer).toHaveBeenCalledOnce();
      expect(executeAdminOperation).not.toHaveBeenCalled();
    },
  );
});
