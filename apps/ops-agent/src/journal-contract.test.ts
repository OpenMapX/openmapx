import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_MAINTENANCE_BUDGET_MS } from "@openmapx/core/ops";
import { afterEach, describe, expect, it } from "vitest";
import { JobTable } from "./job-table";
import { openOpsJobJournal, type PersistedOpsJob } from "./journal";
import { persistedJob } from "./test-fixtures/persisted-job";

const journalFixtures = new URL(
  "../../../packages/core/src/build-artifacts/__fixtures__/journal-v1/",
  import.meta.url,
);
/** Inside the 26-hour prepare's deadline. */
const FIXTURE_NOW = Date.parse("2026-12-01T11:00:00.000Z");
const now = () => new Date(FIXTURE_NOW);
const PREPARE_KEY = "opk1_t1_0001a236a03a00_BwcHBwcHBwcHBwcHBwcHBw";
const PAUSED_ROW_ID = "job1_pausedServicePull0001";
const DRAINING_ROW_ID = "job1_drainingServiceBuild01";

function sha256SumsOf(directory: URL): string {
  return readdirSync(fileURLToPath(directory))
    .filter((name) => name !== "SHA256SUMS")
    .sort()
    .map(
      (name) =>
        `${createHash("sha256")
          .update(readFileSync(new URL(name, directory)))
          .digest("hex")}  ${name}\n`,
    )
    .join("");
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** A journal path holding `text`. */
function journalWithText(text: string): string {
  const root = mkdtempSync(join(tmpdir(), "omx-journal-contract-"));
  roots.push(root);
  mkdirSync(join(root, "state"), { mode: 0o700 });
  const path = join(root, "state", "jobs.json");
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}
const journalCopy = (name: string) =>
  journalWithText(readFileSync(new URL(name, journalFixtures), "utf8"));
const writtenAt = (path: string) => JSON.parse(readFileSync(path, "utf8"));

function newPullRow(): PersistedOpsJob {
  return persistedJob(
    {
      kind: "service.pull",
      serviceId: "valhalla",
      expectedConfigurationRevisionId: `cfg1_${"a".repeat(43)}`,
    },
    {
      operationId: "job1_newServicePullRow001",
      operationKey: "opk1_newServicePullRow001",
      submittedAt: "2026-12-01T10:30:00.000Z",
    },
  );
}

describe("agent journal version 1", () => {
  it("keeps the version-1 journal fixtures byte for byte", () => {
    // Frozen once released: a change here is an agent state format change.
    expect(sha256SumsOf(journalFixtures)).toBe(
      readFileSync(new URL("SHA256SUMS", journalFixtures), "utf8"),
    );
  });

  it("reads the version-1 journal: a 26-hour release-mode prepare with its execution, and finished rows", async () => {
    const journal = await openOpsJobJournal(journalCopy("jobs.json"), { now });
    expect(journal.records().map((job) => job.operation.kind)).toEqual([
      "configurationMaintenance.prepare",
      "service.pull",
      "services.buildAll",
    ]);
    const prepare = journal.records()[0];
    if (!prepare) throw Error("Fixture row missing");
    // The agent that opens a journal fails what was running as interrupted.
    expect(prepare).toMatchObject({
      state: "failed",
      errorClass: "recovery_required",
      interrupted: true,
    });
    expect(prepare.deadlineAt - prepare.admittedAt).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
    expect(prepare.execution?.reservations.map((slot) => slot.phase)).toEqual(["release-handoff"]);
    expect(prepare.execution?.progress.children).toHaveLength(1);
    expect(journal.records()[1]?.state).toBe("succeeded");
    expect(journal.records()[2]).toMatchObject({ state: "failed", errorClass: "busy" });
    expect(journal.foreignRecords()).toEqual([]);
  });

  it("reads the version-1 journal's finish and revert rows as this release's own", async () => {
    const journal = await openOpsJobJournal(journalCopy("jobs-release-roots.json"), { now });
    const revert = journal.records().find((job) => job.operation.kind === "release.revert");
    if (!revert) throw Error("Fixture row missing");
    // The agent that opens a journal fails what was running as interrupted;
    // the root it admitted for 26 hours stays valid.
    expect(revert).toMatchObject({ state: "failed", interrupted: true });
    expect(revert.deadlineAt - revert.admittedAt).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
    const finish = journal.records().find((job) => job.operation.kind === "release.finish");
    expect(finish).toMatchObject({
      state: "succeeded",
      result: { attemptId: "7a3f4e5d-6c7b-48a9-9c8d-7e6f5a4b3c21" },
    });
    expect(finish && finish.deadlineAt - finish.admittedAt).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
    expect(journal.foreignRecords()).toEqual([]);
  });

  it("reads the version-1 journal's revert root settled without an attempt as this release's own", async () => {
    const journal = await openOpsJobJournal(journalCopy("jobs-release-not-written.json"), { now });
    const [revert] = journal.records();
    expect(revert).toMatchObject({
      state: "failed",
      interrupted: true,
      operation: { kind: "release.revert" },
      execution: {
        progress: {
          phase: "settled",
          settlement: { receipt: { kind: "release-attempt-not-written" } },
        },
      },
    });
    expect(journal.foreignRecords()).toEqual([]);
  });

  it("reads a journal a later release wrote and keeps its unknown fields when it rewrites it", async () => {
    const path = journalCopy("jobs-later.json");
    const journal = await openOpsJobJournal(path, { now });
    const prepare = journal.records().find((job) => job.operationKey === PREPARE_KEY);
    expect(prepare?.operation.kind).toBe("configurationMaintenance.prepare");
    await journal.replace(journal.records());
    const written = writtenAt(path);
    expect(written.version).toBe(1);
    expect(written.laterJournalField).toEqual({ a: 1 });
    const row = written.jobs.find(
      (job: { operationKey: string }) => job.operationKey === PREPARE_KEY,
    );
    expect(row.laterRowField).toBe("kept");
    expect(row.execution.laterExecutionField).toBe(1);
    expect(row.execution.progress.laterProgressField).toBe(2);
    expect(row.state).toBe("failed");
  });

  it("keeps a later release's row fields when the job table writes the journal", async () => {
    const path = journalCopy("jobs-later.json");
    const table = new JobTable({
      journal: await openOpsJobJournal(path, { now }),
      now,
      maxJobEntries: 16,
      jobRetentionMs: 72 * 3600_000,
      controlRoots: true,
      settlement: {
        observe: async () => undefined,
        settle: async (input) => ({ state: input.state, updates: input.updates }),
        cancel: async () => {},
        dropsFailureResultOnSuccess: () => false,
      },
    });
    await table.persist();
    const row = writtenAt(path).jobs.find(
      (job: { operationKey: string }) => job.operationKey === PREPARE_KEY,
    );
    expect(row.laterRowField).toBe("kept");
    expect(row.execution.laterExecutionField).toBe(1);
    expect(row.state).toBe("failed");
  });

  it("fails only the row when a row in an unknown state carries a settlement", async () => {
    const later = writtenAt(journalCopy("jobs-later.json"));
    const settlement = {
      outcome: "not_committed",
      summary: { reason: "conflict", cleanupFailed: false },
    };
    const jobs = later.jobs.map((job: { operationId: string }) =>
      job.operationId === PAUSED_ROW_ID
        ? { ...job, state: "archived", terminalAt: "2026-12-01T10:05:00.000Z", settlement }
        : job,
    );
    const journal = await openOpsJobJournal(journalWithText(JSON.stringify({ ...later, jobs })), {
      now,
    });
    const paused = journal.foreignRecords().find((row) => row.operationId === PAUSED_ROW_ID);
    expect(paused).toMatchObject({ state: "failed", recoveryRequired: true, settlement });
    expect(journal.records().map((job) => job.operationKey)).toContain(PREPARE_KEY);
  });

  it("fails an unfinished row with an unknown state or phase as recovery_required instead of refusing the journal", async () => {
    const journal = await openOpsJobJournal(journalCopy("jobs-later.json"), { now });
    const failed = journal
      .foreignRecords()
      .filter((row) => row.recoveryRequired)
      .map((row) => row.operationId);
    expect(failed.sort()).toEqual([DRAINING_ROW_ID, PAUSED_ROW_ID].sort());
    expect(journal.foreignRecords().find((row) => row.operationId === PAUSED_ROW_ID)?.state).toBe(
      "failed",
    );
    expect(journal.records().map((job) => job.operationId)).not.toContain(PAUSED_ROW_ID);
  });

  it("refuses a journal of version 2", async () => {
    await expect(
      openOpsJobJournal(journalWithText(JSON.stringify({ version: 2, jobs: [] })), { now }),
    ).rejects.toThrow("Ops job journal is unavailable");
  });

  it("refuses to persist a new row of this release that carries an unknown field", async () => {
    const journal = await openOpsJobJournal(journalCopy("jobs.json"), { now });
    await expect(
      journal.replace([...journal.records(), { ...newPullRow(), laterRowField: 1 } as never]),
    ).rejects.toThrow();
    await expect(
      journal.replace([...journal.records(), { ...newPullRow(), state: "paused" } as never]),
    ).rejects.toThrow();
    await expect(journal.replace([...journal.records(), newPullRow()])).resolves.toBeUndefined();
  });
});
