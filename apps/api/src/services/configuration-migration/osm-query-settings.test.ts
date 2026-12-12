import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  persist: vi.fn(),
  warn: vi.fn(),
  allow: false,
  writer: {},
  verify: vi.fn(),
  transaction: vi.fn(),
  discard: vi.fn(),
}));
vi.mock("../../account/auth-policy", () => ({ authPolicyKeys: [] }));
vi.mock("../../process-logger", () => ({ processLogger: { warn: mocks.warn } }));
// A committed save whose host application failed: the job reports "partial".
vi.mock("../trusted-config-outcome", () => ({ completeTrustedConfigurationApply: () => false }));
vi.mock("../settings", () => ({
  resolveSettingValues: mocks.load,
}));
vi.mock("../administrative-configuration-writer-owner", () => ({
  withAdministrativeConfigurationJob: (_ctx: unknown, run: () => unknown) => run(),
  withAdministrativeConfigurationWriter: (_input: unknown, run: (writer: unknown) => unknown) =>
    run({}),
}));
vi.mock("../administrative-configuration-writer", () => ({
  currentAdministrativeConfigurationWriter: () => mocks.writer,
  administrativeConfigurationState: () => ({
    job: jobContext(),
    participant: { mode: "apply", verify: mocks.verify },
  }),
  withConfigurationWriteTransaction: mocks.transaction,
  ConfigurationWriteRolledBack: class extends Error {},
  ConfigurationWriteCommitUnknown: class extends Error {},
}));
vi.mock("../configuration-candidate-store", () => ({
  discardConfigurationCandidate: mocks.discard,
}));
vi.mock("../admin-job-state", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../admin-job-state")>()),
  writeAdminJobCandidate: async () => ({}),
}));
vi.mock("../../integration-host", () => ({}));
vi.mock("../configuration-commit-participant", () => ({
  withConfigurationCommitParticipant: (
    _writer: unknown,
    _participant: unknown,
    run: () => unknown,
  ) => run(),
}));
vi.mock("../prospective-configuration", () => ({
  prepareProspectiveConfiguration: async () => ({
    state: {
      phase: "candidate_prepared",
      writer: mocks.writer,
      record: {},
      rows: {},
      sourceRows: {},
      overlay: { purpose: "migration" },
    },
  }),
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
      settings: {
        "osmQuery.primaryEngine": "overpass",
        "osmQuery.allowPublicOverpass": mocks.allow,
      },
    },
  }),
}));

import type { JobContext } from "../job-runner";
import {
  loadOsmQuerySettings,
  recomputeOsmQueryEngineState,
  setOsmQueryRegistryReader,
  withOsmQuerySettingsWrite,
} from "../osm-query-engine-state";
import { runConfigurationMigration } from "./apply";
import { MigrationConflict } from "./staging";

afterEach(() => {
  setOsmQueryEngineState(null);
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "overpass:80");
  setOsmQueryRegistryReader(() => ({
    selectionVerified: true,
    services: [],
    appliedIds: new Set(["overpass"]),
  }));
  mocks.load
    .mockReset()
    .mockResolvedValue({ "osmQuery.primaryEngine": "auto", "osmQuery.allowPublicOverpass": true });
  mocks.allow = true;
  mocks.persist.mockResolvedValue({ saved: "committed", application: { outcome: "failed" } });
  await runConfigurationMigration(jobContext(), input);
  mocks.allow = false;
  recomputeOsmQueryEngineState();
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(true);
  mocks.load.mockClear().mockResolvedValue({
    "osmQuery.primaryEngine": "overpass",
    "osmQuery.allowPublicOverpass": false,
  });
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
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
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
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
  expect(mocks.warn).toHaveBeenCalledOnce();
});

it("a failed settings refresh does not mask the error persisting raised", async () => {
  mocks.persist.mockRejectedValue(new Error("host apply failed after SQL commit"));
  mocks.load.mockRejectedValue(new Error("settings read failed"));
  await expect(runConfigurationMigration(jobContext(), input)).rejects.toThrow("host apply failed");
});

it("an imported opt-out blocks public fallback while host apply is still pending", async () => {
  mocks.persist.mockImplementation(async () => {
    recomputeOsmQueryEngineState();
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
    return { saved: "committed", application: { outcome: "failed" } };
  });
  await runConfigurationMigration(jobContext(), input);
});

it.each(["notStarted", "rolledBack"])(
  "a PATCH invalidating the migration witness leaves no hold when the import is %s",
  async (outcome) => {
    const verifying = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { persistAndApplyProspectiveConfiguration } = await vi.importActual<
      typeof import("../prospective-configuration")
    >("../prospective-configuration");
    const { ConfigurationWriteRolledBack } = await import("../administrative-configuration-writer");
    mocks.persist.mockImplementation(persistAndApplyProspectiveConfiguration);
    let version = 1;
    const witness = version;
    const verify = async () => {
      verifying.resolve();
      await resume.promise;
      if (version !== witness) throw new MigrationConflict();
    };
    mocks.verify
      .mockReset()
      .mockImplementationOnce(outcome === "notStarted" ? verify : async () => {});
    mocks.discard.mockReset();
    mocks.transaction.mockReset().mockImplementation(async () => {
      // The participant repeats the witness check under the transaction lock.
      try {
        await verify();
      } catch (error) {
        throw new ConfigurationWriteRolledBack(error);
      }
    });
    if (outcome === "rolledBack")
      mocks.discard.mockRejectedValueOnce(new Error("abandon failed after rollback"));
    const migration = runConfigurationMigration(jobContext(), input);
    await verifying.promise;
    await withOsmQuerySettingsWrite(
      { "osmQuery.allowPublicOverpass": true },
      async () => {
        version++;
        mocks.load.mockResolvedValue({
          "osmQuery.primaryEngine": "auto",
          "osmQuery.allowPublicOverpass": true,
        });
      },
      () => "committed",
      mocks.warn,
    );
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
    resume.resolve();
    await expect(migration).rejects.toThrow(
      outcome === "notStarted" ? MigrationConflict : /abandon failed/,
    );
    expect(mocks.transaction).toHaveBeenCalledTimes(outcome === "notStarted" ? 0 : 1);
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(true);
  },
);

it("keeps the hold when the migration transaction loses its commit acknowledgement", async () => {
  const { persistAndApplyProspectiveConfiguration } = await vi.importActual<
    typeof import("../prospective-configuration")
  >("../prospective-configuration");
  const { ConfigurationWriteCommitUnknown } = await import(
    "../administrative-configuration-writer"
  );
  mocks.persist.mockImplementation(persistAndApplyProspectiveConfiguration);
  mocks.verify.mockReset().mockResolvedValue(undefined);
  mocks.transaction
    .mockReset()
    .mockRejectedValue(new ConfigurationWriteCommitUnknown(new Error("lost acknowledgement")));
  mocks.load.mockResolvedValue({
    "osmQuery.primaryEngine": "auto",
    "osmQuery.allowPublicOverpass": true,
  });
  await expect(runConfigurationMigration(jobContext(), input)).rejects.toMatchObject({
    reason: "recovery_required",
  });
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
});

it.each(["throw", "unknown", "unchanged"])(
  "an ambiguous import (%s) cannot reopen public access from the old row",
  async (failure) => {
    mocks.load.mockResolvedValue({
      "osmQuery.primaryEngine": "auto",
      "osmQuery.allowPublicOverpass": true,
    });
    if (failure === "throw") {
      mocks.persist.mockRejectedValue(new Error("lost acknowledgement"));
      await expect(runConfigurationMigration(jobContext(), input)).rejects.toThrow(
        "lost acknowledgement",
      );
    } else {
      mocks.persist.mockResolvedValue({ saved: failure, application: { outcome: "unknown" } });
      await expect(runConfigurationMigration(jobContext(), input)).rejects.toMatchObject({
        reason: "recovery_required",
      });
    }
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
    await loadOsmQuerySettings();
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
  },
);
