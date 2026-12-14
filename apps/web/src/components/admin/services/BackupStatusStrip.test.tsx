// @vitest-environment jsdom

import type { AdminBackupStatus } from "@openmapx/core/api-contracts";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, render, screen, within } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { BackupStatusStrip } from "./BackupStatusStrip";

const GiB = 1024 ** 3;
const baseStatus: AdminBackupStatus = {
  lastSucceededAt: "2026-12-01T04:23:00.000Z",
  lastInstanceBackupAt: "2026-12-01T04:23:00.000Z",
  lastFailedAt: null,
  lastRun: {
    jobId: "job-run",
    type: "backup.schedule.run",
    outcome: "succeeded",
    at: "2026-12-01T04:40:00.000Z",
  },
  scheduleEnabled: true,
  scheduleTime: "",
  nextScheduledAt: "2026-12-02T04:23:00.000Z",
  backupsFilesystem: { freeBytes: 50 * GiB, totalBytes: 100 * GiB, level: "ok" },
  lastPrune: { at: "2026-12-01T05:00:00.000Z", ok: true },
  stale: null,
  slotHolder: null,
  verifying: false,
  verifyWeekly: true,
  lastRestoreTest: null,
  verification: null,
  count: 3,
  totalBytes: 12 * GiB,
  inventoryAvailable: true,
  newestOffHostCopyAt: null,
  encryption: "off",
  target: null,
};

function serveStatus(overrides: Partial<AdminBackupStatus> = {}, status = 200) {
  fetchMock.mockImplementation(async (input: string) => {
    expect(new URL(input).pathname).toBe("/api/admin/services/backups/status");
    return status === 200
      ? Response.json({ ...baseStatus, ...overrides })
      : Response.json({ error: "The backup status is not available" }, { status });
  });
}

let wrapper: ({ children }: { children: ReactNode }) => ReactNode;
beforeEach(() => {
  wrapper = createQueryWrapper();
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

describe("BackupStatusStrip", () => {
  it("shows the next slot and the free space", async () => {
    serveStatus({
      nextScheduledAt: "2026-12-02T04:23:00.000Z",
      scheduleEnabled: true,
      backupsFilesystem: { freeBytes: 50 * GiB, totalBytes: 100 * GiB, level: "ok" },
    });
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText(/Next backup/)).toBeVisible();
    expect(screen.getByText(/50(\.0)? GB free/)).toBeVisible();
    expect(screen.getByText("Daily, at this instance's default time")).toBeVisible();
  });

  it("states whether new exports can be encrypted, and the target's facts only with a target", async () => {
    serveStatus();
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText("Encryption for new copies and downloads")).toBeVisible();
    expect(screen.getByText("No keys configured")).toBeVisible();
    expect(screen.queryByText("Newest off-host copy")).toBeNull();
    expect(screen.queryByText("Expiry rule on the target")).toBeNull();
  });

  it("says when the recipients are of a kind this release cannot encrypt to", async () => {
    serveStatus({ encryption: "unsupported" });
    render(<BackupStatusStrip />, { wrapper });
    const encryption = (await screen.findByText("Encryption for new copies and downloads"))
      .parentElement as HTMLElement;
    expect(encryption).toHaveTextContent("Unsupported keys");
  });

  it("says when the target could not be listed yet and the rule is unknown", async () => {
    serveStatus({
      encryption: null,
      target: {
        id: "backup-target-s3",
        label: "Example Storage",
        prefix: null,
        state: "pending",
        error: null,
        copyCount: null,
        lifecycleRule: "unchecked",
        refusal: null,
        expiryDays: 31,
        copiesNeedingRemovedKey: null,
        unreadable: [],
        lastCopy: null,
        lastRetention: null,
      },
    });
    render(<BackupStatusStrip />, { wrapper });
    const newest = (await screen.findByText("Newest off-host copy")).parentElement as HTMLElement;
    expect(newest).toHaveTextContent("Unknown");
    const rule = screen.getByText("Expiry rule on the target").parentElement as HTMLElement;
    expect(rule).toHaveTextContent("Unknown");
    const encryption = screen.getByText("Encryption for new copies and downloads")
      .parentElement as HTMLElement;
    expect(encryption).toHaveTextContent("Unknown");
  });

  it("says when the schedule is off", async () => {
    serveStatus({ scheduleEnabled: false, nextScheduledAt: null });
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText("Schedule off")).toBeVisible();
  });

  it("names a running scheduled backup and keeps diagnostics and the update check available", async () => {
    serveStatus({
      slotHolder: {
        jobId: "job-scheduled",
        type: "backup.schedule.run",
        operation: null,
        status: "running",
        startedAt: "2026-12-02T04:23:05.000Z",
      },
    });
    render(<BackupStatusStrip />, { wrapper });
    const notice = (await screen.findByText(/A scheduled backup has been running since/)).closest(
      "[role=alert]",
    ) as HTMLElement;
    expect(
      within(notice).getByText(
        "Diagnostics and the update check stay available while a backup runs.",
      ),
    ).toBeVisible();
    expect(within(notice).getByRole("link", { name: "Open job" })).toHaveAttribute(
      "href",
      expect.stringContaining("job-scheduled"),
    );
  });

  it("names a queued manual restore", async () => {
    serveStatus({
      slotHolder: {
        jobId: "job-restore",
        type: "backup.operation.run",
        operation: "restore",
        status: "queued",
        startedAt: null,
      },
    });
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText("A restore is queued.")).toBeVisible();
  });

  it("warns when no instance backup succeeded for two days", async () => {
    serveStatus({ stale: { severity: "critical", since: "2026-11-29T04:23:00.000Z" } });
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText(/No instance backup has succeeded since/)).toBeVisible();
  });

  it("reports a failed last run with its job", async () => {
    serveStatus({
      lastFailedAt: "2026-12-01T04:30:00.000Z",
      lastRun: {
        jobId: "job-failed",
        type: "backup.schedule.run",
        outcome: "failed",
        at: "2026-12-01T04:30:00.000Z",
      },
    });
    render(<BackupStatusStrip />, { wrapper });
    const alert = (await screen.findByText(/The last backup failed on/)).closest(
      "[role=alert]",
    ) as HTMLElement;
    expect(within(alert).getByRole("link", { name: "Open job" })).toHaveAttribute(
      "href",
      expect.stringContaining("job-failed"),
    );
    expect(screen.getByText(/^Failed, /)).toBeVisible();
  });

  it("names the problems of a failed prune", async () => {
    serveStatus({
      lastPrune: { at: "2026-12-01T05:00:00.000Z", ok: false, problems: ["disk full"] },
    });
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText(/The last prune .* failed: disk full/)).toBeVisible();
  });

  it("keeps the schedule, the last run and the running job when the store cannot be listed", async () => {
    serveStatus({
      inventoryAvailable: false,
      lastSucceededAt: null,
      lastInstanceBackupAt: null,
      nextScheduledAt: null,
      lastPrune: null,
      backupsFilesystem: null,
      verifying: null,
      count: null,
      totalBytes: null,
      slotHolder: {
        jobId: "job-scheduled",
        type: "backup.schedule.run",
        operation: null,
        status: "running",
        startedAt: "2026-12-02T04:23:05.000Z",
      },
    });
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText(/The backup store cannot be listed right now/)).toBeVisible();
    expect(screen.getByText(/A scheduled backup has been running since/)).toBeVisible();
    expect(screen.getByText(/^Succeeded, /)).toBeVisible();
    expect(screen.getByText("Daily, at this instance's default time")).toBeVisible();
    expect(
      screen.getByText("On; the next time is not known while the store cannot be listed"),
    ).toBeVisible();
    expect(screen.queryByText("Schedule off")).toBeNull();
    expect(screen.queryByText("None yet")).toBeNull();
  });

  describe("restore tests", () => {
    const restoreTest = (
      outcome: "passed" | "failed" | "skipped",
      message: string | null = null,
      reason: NonNullable<AdminBackupStatus["lastRestoreTest"]>["reason"] = null,
    ): NonNullable<AdminBackupStatus["lastRestoreTest"]> => ({
      at: "2026-11-30T06:00:00.000Z",
      backup: "backup-2026-11-30",
      ok: outcome === "passed",
      durationMs: 412_000,
      skipped: outcome === "skipped" ? "disk" : null,
      message,
      reason,
    });
    const fact = async () =>
      (await screen.findByText("Last restore test")).parentElement as HTMLElement;
    const failedAlert = () =>
      screen
        .getByText(/The restore test of backup-2026-11-30/)
        .closest("[role=alert]") as HTMLElement;

    it("shows the last weekly test that passed, the backup it tested and that the weekly test is on", async () => {
      serveStatus({ lastRestoreTest: restoreTest("passed") });
      render(<BackupStatusStrip />, { wrapper });
      const cell = await fact();
      expect(within(cell).getByText("Passed")).toBeVisible();
      expect(cell).toHaveTextContent(/backup-2026-11-30, 6 min 52 s/);
      expect(cell).toHaveTextContent("Weekly test on");
      expect(screen.queryByText(/restore test of/i)).toBeNull();
      expect(cell).not.toHaveTextContent("Message from the operations agent:");
    });

    it("shows the agent's note on a passed test, labelled and in English", async () => {
      const note = "Free space on the Docker filesystem could not be measured";
      serveStatus({ lastRestoreTest: restoreTest("passed", note) });
      render(<BackupStatusStrip />, { wrapper });
      const cell = await fact();
      expect(cell).toHaveTextContent(`Message from the operations agent: ${note}`);
      expect(within(cell).getByText(note)).toHaveAttribute("lang", "en");
    });

    it("reports a failed test by its recorded reason, with the agent's message as labelled detail", async () => {
      serveStatus({
        lastRestoreTest: restoreTest("failed", "pg_restore exited with code 1", "restore_failed"),
      });
      render(<BackupStatusStrip />, { wrapper });
      expect(within(await fact()).getByText("Failed")).toBeVisible();
      const alert = failedAlert();
      expect(alert).toHaveTextContent(
        /failed: the database dump did not load into a throwaway database\./,
      );
      expect(alert).toHaveTextContent("Message from the operations agent:");
      expect(within(alert).getByText("pg_restore exited with code 1")).toHaveAttribute(
        "lang",
        "en",
      );
    });

    it.each([
      ["image_missing", /failed: the PostgreSQL image the test needs is not on this host\./],
      ["docker_error", /failed: Docker could not run the throwaway database\./],
      ["digest_mismatch", /failed: the database dump does not match its manifest\./],
      ["cancelled", /was cancelled before it finished\./],
    ] as const)("names the cause %s in the headline", async (reason, headline) => {
      serveStatus({ lastRestoreTest: restoreTest("failed", "detail", reason) });
      render(<BackupStatusStrip />, { wrapper });
      await fact();
      expect(failedAlert()).toHaveTextContent(headline);
    });

    it.each([null, "other"] as const)(
      "claims no cause for a failed test with reason %s",
      async (reason) => {
        serveStatus({ lastRestoreTest: restoreTest("failed", null, reason) });
        render(<BackupStatusStrip />, { wrapper });
        await fact();
        const alert = failedAlert();
        expect(alert).toHaveTextContent(/The restore test of backup-2026-11-30 \(.*\) failed\.$/);
        expect(alert).not.toHaveTextContent("Message from the operations agent:");
      },
    );

    it("explains a test skipped for lack of space and shows the agent's measurement", async () => {
      serveStatus({ lastRestoreTest: restoreTest("skipped", "12 GB free, 30 GB needed") });
      render(<BackupStatusStrip />, { wrapper });
      expect(within(await fact()).getByText("Skipped")).toBeVisible();
      const alert = screen
        .getByText(/was skipped: the Docker filesystem lacks free space/)
        .closest("[role=alert]") as HTMLElement;
      expect(alert).toHaveTextContent(
        "Message from the operations agent: 12 GB free, 30 GB needed",
      );
      expect(within(alert).getByText("12 GB free, 30 GB needed")).toHaveAttribute("lang", "en");
    });

    it("says a restore test runs without naming a backup when its job names none", async () => {
      serveStatus({
        verification: {
          jobId: "job-verify",
          name: null,
          level: "restore",
          status: "queued",
          startedAt: null,
        },
      });
      render(<BackupStatusStrip />, { wrapper });
      expect(await screen.findByText("A restore test is queued.")).toBeVisible();
      expect(screen.queryByText(/restore test of\s+is/)).toBeNull();
    });

    it("names the backup under test and links its job instead of a generic holder notice", async () => {
      const verification = {
        jobId: "job-verify",
        name: "backup-2026-11-30",
        level: "restore" as const,
        status: "running" as const,
        startedAt: "2026-12-01T06:00:00.000Z",
      };
      serveStatus({
        verifying: true,
        verification,
        slotHolder: {
          jobId: "job-verify",
          type: "backup.verify.run",
          operation: null,
          status: "running",
          startedAt: "2026-12-01T06:00:00.000Z",
        },
      });
      render(<BackupStatusStrip />, { wrapper });
      const alert = (
        await screen.findByText(/A restore test of backup-2026-11-30 has been running since/)
      ).closest("[role=alert]") as HTMLElement;
      expect(within(alert).getByRole("link", { name: "Open job" })).toHaveAttribute(
        "href",
        expect.stringContaining("job-verify"),
      );
      expect(screen.queryByText(/A backup verification/)).toBeNull();
      expect(screen.queryByText(/holds the restore-test lock/)).toBeNull();
    });

    it("explains the shared restore lock without suggesting it is safe to remove", async () => {
      serveStatus({ verifying: true });
      render(<BackupStatusStrip />, { wrapper });
      const alert = (
        await screen.findByText("A restore or restore test holds the restore-test lock.")
      ).closest("[role=alert]") as HTMLElement;
      expect(alert).toHaveTextContent(
        "Run openmapx control status on the host. Wait for any running operation to finish.",
      );
      expect(
        within(alert).getByRole("link", { name: "If the holder has stopped" }),
      ).toHaveAttribute(
        "href",
        "https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains",
      );
      expect(alert).not.toHaveTextContent("control clear");
    });

    it("says when the weekly test is off and none was recorded", async () => {
      serveStatus({ verifyWeekly: false });
      render(<BackupStatusStrip />, { wrapper });
      const cell = await fact();
      expect(cell).toHaveTextContent("None yet");
      expect(cell).toHaveTextContent("Weekly test off");
    });
  });

  it("says when the status cannot be read", async () => {
    serveStatus({}, 503);
    render(<BackupStatusStrip />, { wrapper });
    expect(await screen.findByText(/The backup status could not be loaded/)).toHaveTextContent(
      /Refresh.*downloads and off-host copies/,
    );
    expect(screen.queryByText(/BACKUP_RECIPIENTS/)).toBeNull();
  });
});
