import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { load, persist } = vi.hoisted(() => ({ load: vi.fn(), persist: vi.fn() }));
vi.mock("../../account/auth-policy", () => ({ authPolicyKeys: [] }));
vi.mock("../../process-logger", () => ({ processLogger: { warn: vi.fn() } }));
vi.mock("../settings", () => ({ resolveSettingValues: load }));
vi.mock("../administrative-configuration-writer-owner", () => ({
  withAdministrativeConfigurationJob: (_ctx: unknown, run: () => unknown) => run(),
  withAdministrativeConfigurationWriter: (_input: unknown, run: (writer: unknown) => unknown) =>
    run({}),
}));
vi.mock("../configuration-commit-participant", () => ({
  withConfigurationCommitParticipant: (_w: unknown, _p: unknown, run: () => unknown) => run(),
}));
vi.mock("../prospective-configuration", () => ({
  prepareProspectiveConfiguration: async () => ({}),
  persistAndApplyProspectiveConfiguration: persist,
}));
vi.mock("./participant", () => ({
  prepareStagedMigrationParticipant: async () => ({ participant: {}, overlay: { changes: [] } }),
}));
vi.mock("./preview", () => ({ previewConfigurationMigration: vi.fn() }));
vi.mock("./staging", () => ({
  readMigrationStage: async () => ({
    kind: "migration",
    value: { overlay: { changes: [] }, settings: { "osmQuery.allowPublicOverpass": false } },
  }),
}));

import type { JobContext } from "../job-runner";
import { didOsmQuerySettingsReadFail, loadOsmQuerySettings } from "../osm-query-engine-state";
import { runConfigurationMigration } from "./apply";

const settings = (allowed: boolean) => ({
  "osmQuery.primaryEngine": "auto",
  "osmQuery.allowPublicOverpass": allowed,
});
afterEach(() => setOsmQueryEngineState(null));
beforeEach(async () => {
  load.mockResolvedValueOnce(settings(true));
  await loadOsmQuerySettings();
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(true);
});

function migrate() {
  const ctx = {
    checkpoint: vi.fn(),
    jobId: "job",
    signal: new AbortController().signal,
  } as unknown as JobContext;
  return runConfigurationMigration(ctx, {
    actorId: "actor",
    operationKey: "operation",
    previewId: "preview",
    fingerprint: "fingerprint",
    kind: "migration",
  });
}

it.each([true, false])(
  "preserves the host failure after refresh (readable %s)",
  async (readable) => {
    const failure = new Error("host apply failed after SQL commit");
    persist.mockRejectedValueOnce(failure);
    if (readable) load.mockResolvedValueOnce(settings(false));
    else load.mockRejectedValueOnce(new Error("settings read failed"));
    await expect(migrate()).rejects.toBe(failure);
    expect(didOsmQuerySettingsReadFail()).toBe(!readable);
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
  },
);

it("preserves a partial result if the settings refresh fails", async () => {
  persist.mockResolvedValueOnce({ saved: "committed", application: { outcome: "not_committed" } });
  load.mockRejectedValueOnce(new Error("settings read failed"));
  await expect(migrate()).resolves.toMatchObject({ value: { outcome: "partial" } });
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
});
