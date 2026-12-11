import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  recompute: vi.fn(),
  persist: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("../../account/auth-policy", () => ({ authPolicyKeys: [] }));
vi.mock("../../process-logger", () => ({ processLogger: { warn: mocks.warn } }));
// A committed save whose host application failed: the job reports "partial".
vi.mock("../trusted-config-outcome", () => ({ completeTrustedConfigurationApply: () => false }));
vi.mock("../osm-query-engine-state", () => ({
  loadOsmQuerySettings: mocks.load,
  recomputeOsmQueryEngineState: mocks.recompute,
}));
vi.mock("../administrative-configuration-writer-owner", () => ({
  withAdministrativeConfigurationJob: (_ctx: unknown, run: () => unknown) => run(),
  withAdministrativeConfigurationWriter: (_input: unknown, run: (writer: unknown) => unknown) =>
    run({}),
}));
vi.mock("../configuration-commit-participant", () => ({
  withConfigurationCommitParticipant: (
    _writer: unknown,
    _participant: unknown,
    run: () => unknown,
  ) => run(),
}));
vi.mock("../prospective-configuration", () => ({
  prepareProspectiveConfiguration: async () => ({}),
  persistAndApplyProspectiveConfiguration: mocks.persist,
  discardStagedMigrationPreview: vi.fn(),
  reloadProspectiveIntegrations: vi.fn(),
  retireSettledProspectiveConfiguration: vi.fn(),
}));
vi.mock("./participant", () => ({
  prepareStagedMigrationParticipant: async () => ({ participant: {}, overlay: { changes: [] } }),
}));
vi.mock("./preview", () => ({ previewConfigurationMigration: vi.fn() }));
vi.mock("./staging", () => ({
  MigrationConflict: class extends Error {},
  readMigrationStage: async () => ({
    kind: "migration",
    value: {
      expectedCurrentRevisionId: null,
      overlay: { changes: [] },
      settings: { "osmQuery.primaryEngine": "overpass" },
    },
  }),
}));

import type { JobContext } from "../job-runner";
import { runConfigurationMigration } from "./apply";

beforeEach(() => {
  mocks.load.mockReset().mockResolvedValue(undefined);
  mocks.recompute.mockReset();
  mocks.persist.mockReset();
  mocks.warn.mockReset();
});

function jobContext(): JobContext {
  return {
    checkpoint: vi.fn(async () => {}),
    checkpointResult: {},
    jobId: "job",
    signal: new AbortController().signal,
  } as unknown as JobContext;
}
const input = {
  actorId: "actor",
  operationKey: "operation",
  previewId: "preview",
  fingerprint: "fingerprint",
  kind: "migration",
} as const;

it("refreshes committed OSM settings even when later host application fails", async () => {
  mocks.persist.mockRejectedValue(new Error("host apply failed after SQL commit"));
  const ctx = {
    checkpoint: vi.fn(async () => {}),
    checkpointResult: {},
    jobId: "job",
    signal: new AbortController().signal,
  } as unknown as JobContext;
  await expect(
    runConfigurationMigration(ctx, {
      actorId: "actor",
      operationKey: "operation",
      previewId: "preview",
      fingerprint: "fingerprint",
      kind: "migration",
    }),
  ).rejects.toThrow("host apply failed");
  expect(mocks.load).toHaveBeenCalledOnce();
  expect(mocks.recompute).toHaveBeenCalledOnce();
});

it("a failed settings refresh does not fail a migration that persisted", async () => {
  mocks.persist.mockResolvedValue({
    saved: "committed",
    application: { outcome: "failed" },
  });
  mocks.load.mockRejectedValue(new Error("settings read failed"));
  await expect(runConfigurationMigration(jobContext(), input)).resolves.toMatchObject({
    value: { outcome: "partial" },
  });
  expect(mocks.recompute).not.toHaveBeenCalled();
  expect(mocks.warn).toHaveBeenCalledOnce();
});

it("a failed settings refresh does not mask the error persisting raised", async () => {
  mocks.persist.mockRejectedValue(new Error("host apply failed after SQL commit"));
  mocks.load.mockRejectedValue(new Error("settings read failed"));
  await expect(runConfigurationMigration(jobContext(), input)).rejects.toThrow("host apply failed");
});
