// @vitest-environment jsdom

import type { AdminBackupStatus } from "@openmapx/core/api-contracts";
import de from "@openmapx/i18n/locales/de.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryWrapper, renderWithIntl } from "@/test";

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";

import { BackupsPage } from "../BackupsPage";

const status: AdminBackupStatus = {
  lastSucceededAt: null,
  lastInstanceBackupAt: null,
  lastFailedAt: null,
  lastRun: null,
  scheduleEnabled: false,
  scheduleTime: "",
  nextScheduledAt: null,
  backupsFilesystem: null,
  lastPrune: null,
  stale: null,
  slotHolder: null,
  verifying: false,
  verifyWeekly: true,
  lastRestoreTest: null,
  verification: null,
  count: 0,
  totalBytes: 0,
  inventoryAvailable: true,
  newestOffHostCopyAt: null,
  encryption: null,
  target: null,
};

function serve(invalidEntryCount: number, encryption: AdminBackupStatus["encryption"] = null) {
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/api/admin/services/backups/status")
      return Response.json({ ...status, encryption });
    if (url.pathname === "/api/admin/services/backups")
      return Response.json({
        backups: [],
        warnings: ["English diagnostic the page does not show"],
        invalidEntryCount,
        root: "ops-agent-managed",
        importLeftovers: [],
        retentionDays: 30,
        target: null,
      });
    if (url.pathname === "/api/admin/settings") return Response.json({ groups: [] });
    return Response.json({ error: "No fixture" }, { status: 404 });
  });
}

async function mountGerman() {
  const Wrapper = createQueryWrapper();
  return renderWithIntl(
    <Wrapper>
      <AdminJobEffectsProvider>
        <BackupsPage />
      </AdminJobEffectsProvider>
    </Wrapper>,
    { locale: "de", messages: de },
  );
}

afterEach(() => {
  fetchMock.mockReset();
});

describe("BackupsPage in German", () => {
  it.each([
    [1, "1 Sicherungseintrag konnte nicht validiert werden"],
    [4, "4 Sicherungseinträge konnten nicht validiert werden"],
  ])("counts %i entries that could not be validated", async (count, text) => {
    serve(count);
    const { findByText, queryByText } = await mountGerman();
    expect(await findByText(text)).toBeVisible();
    expect(queryByText("English diagnostic the page does not show")).toBeNull();
    expect(queryByText(/could not be validated/)).toBeNull();
  });

  it.each(["off", "unsupported", null] as const)(
    "explains unavailable exports in German without an off-host target (%s)",
    async (encryption) => {
      serve(0, encryption);
      const { findByText, getByText, findByRole } = await mountGerman();
      await findByRole("region", { name: "Stand der Sicherungen" });
      expect(await findByText(/BACKUP_RECIPIENTS/)).toHaveTextContent("infra/docker/.env");
      expect(getByText(/Lokale Sicherungen und Wiederherstellungen/)).toBeVisible();
    },
  );

  it("names the backup storage in German", async () => {
    serve(0);
    const { findByText } = await mountGerman();
    expect(
      await findByText("Speicherort der Sicherungen: vom Betriebs-Agenten verwaltet"),
    ).toBeVisible();
  });
});
