import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  recompute: vi.fn(),
  persist: vi.fn(),
}));
vi.mock("../../account/auth-policy", () => ({ authPolicyKeys: [] }));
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
