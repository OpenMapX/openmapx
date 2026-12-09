// @vitest-environment jsdom

import type { AdminBackupStatus, AdminServiceBackup } from "@openmapx/core/api-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryWrapper, render, screen, userEvent, within } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const download = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("@/lib/admin/adminDocumentExit", async (original) => ({
  ...(await original<typeof import("@/lib/admin/adminDocumentExit")>()),
  navigateAdminDocument: download.navigate,
}));
vi.mock("@openmapx/core/api-admin-sdk", async (original) => ({
  ...(await original<typeof import("@openmapx/core/api-admin-sdk")>()),
  // jsdom's page origin is not the fixture API's; the target is what a same-origin page builds.
  getDownloadAdminServiceBackupTarget: async (name: string) => ({
    url: `http://test.local/api/admin/services/backups/${name}/download`,
    ownership: "browser",
  }),
}));

import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";

import { BackupsPage } from "../BackupsPage";

/** Build N backups, oldest first, so we can verify sort-then-slice ordering. */
function makeBackups(count: number): AdminServiceBackup[] {
  return Array.from({ length: count }, (_, i) => {
    // Monotonic ISO timestamps that sort lexicographically by index: index i
    // maps to minute i, so the highest index is the newest backup. createdAt
    // sort is descending (newest first) in the component.
    const minutes = String(i).padStart(2, "0");
    return {
      name: `backup-${String(i).padStart(3, "0")}`,
      createdAt: `2026-01-01T00:${minutes}:00.000Z`,
      release: "1.0.0",
      serviceCount: 1,
      volumeCount: 1,
      totalBytes: 1024,
    };
  });
}

const status: AdminBackupStatus = {
  lastSucceededAt: "2026-12-01T04:23:00.000Z",
  lastInstanceBackupAt: "2026-12-01T04:23:00.000Z",
  lastFailedAt: null,
  lastRun: null,
  scheduleEnabled: true,
  scheduleTime: "04:23",
  nextScheduledAt: "2026-12-02T04:23:00.000Z",
  backupsFilesystem: null,
  lastPrune: null,
  stale: null,
  slotHolder: null,
  verifying: false,
  count: 2,
  totalBytes: 4096,
  inventoryAvailable: true,
};

const RECIPIENT = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
function platformConfiguration(backupRecipients: string[]) {
  const sources = {
    domain: "host",
    acmeEmail: "host",
    releaseSelector: "host",
    defaultRegion: "host",
    backupRetentionDays: "host",
    backupRecipients: "host",
  };
  return {
    expectedCurrentRevisionId: null,
    configuration: { version: 1 },
    values: {
      domain: "maps.example.org",
      acmeEmail: "admin@example.org",
      releaseSelector: "stable",
      defaultRegion: null,
      backupRetentionDays: 30,
      backupRecipients,
    },
    sources,
    pending: [],
  };
}

function serve(
  backups: AdminServiceBackup[] | null,
  {
    statusBody = status,
    importLeftovers = [] as string[],
    invalidEntryCount = 0,
    deleteResponse = () => Response.json({ ok: true, jobId: "delete-job" }),
    recipients = [] as string[] | null | "pending",
  } = {},
) {
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/api/admin/platform/configuration") {
      if (recipients === "pending") return new Promise<Response>(() => {});
      return recipients
        ? Response.json(platformConfiguration(recipients))
        : Response.json({ error: "Platform configuration is unavailable" }, { status: 503 });
    }
    if (init?.method === "DELETE" && url.pathname.startsWith("/api/admin/services/backups/"))
      return deleteResponse();
    if (url.pathname.startsWith("/api/admin/jobs/"))
      return Response.json({ error: "Not found" }, { status: 404 });
    if (url.pathname === "/api/admin/services/backups/status") return Response.json(statusBody);
    if (url.pathname === "/api/admin/services/backups")
      return backups
        ? Response.json({
            backups,
            warnings: invalidEntryCount ? ["English diagnostic the page does not show"] : [],
            invalidEntryCount,
            root: "ops-agent-managed",
            importLeftovers,
            retentionDays: 30,
          })
        : Response.json({ error: "Internal Server Error" }, { status: 500 });
    if (url.pathname === "/api/admin/settings") return Response.json({ groups: [] });
    return Response.json({ error: "No fixture" }, { status: 404 });
  });
}

function mount() {
  return render(
    <AdminJobEffectsProvider>
      <BackupsPage />
    </AdminJobEffectsProvider>,
    { wrapper: createQueryWrapper() },
  );
}

const scheduled: AdminServiceBackup = {
  name: "backup-scheduled",
  createdAt: "2026-12-01T04:23:00.000Z",
  expiresAt: "2099-12-31T04:23:00.000Z",
  release: "2026.12.0",
  purpose: "scheduled",
  scope: "instance",
  labels: { "openmapx.purpose": "scheduled" },
  components: [{ kind: "database", serviceId: "postgis", sizeBytes: 2048 }],
  checks: { integrity: { at: "2026-12-01T05:00:00.000Z", ok: true }, restoreTest: null },
  restorable: true,
  extensions: [],
  serviceCount: 1,
  volumeCount: 0,
  totalBytes: 2048,
};
const missingFile: AdminServiceBackup = {
  name: "backup-broken",
  createdAt: "2026-11-30T04:23:00.000Z",
  serviceCount: 0,
  volumeCount: 0,
  totalBytes: 0,
  corrupt: true,
  corruptReason: "missing_file",
};
const unsafe: AdminServiceBackup = {
  name: "backup-link",
  createdAt: "2026-11-29T04:23:00.000Z",
  serviceCount: 0,
  volumeCount: 0,
  totalBytes: 0,
  corrupt: true,
  corruptReason: "unsafe_entry",
};

afterEach(() => {
  fetchMock.mockReset();
});

describe("BackupsPage", () => {
  it("lists purpose, scope and checks per row and corrupt entries with their reason", async () => {
    serve([scheduled, missingFile]);
    mount();
    expect(await screen.findByText("Scheduled")).toBeVisible();
    expect(screen.getByText(/missing file/i)).toBeVisible();
    const row = screen.getByText("backup-scheduled").closest("tr") as HTMLElement;
    expect(within(row).getByText("Instance")).toBeVisible();
    expect(within(row).getByText(/^Verified /)).toBeVisible();
    expect(within(row).getByText("2026.12.0")).toBeVisible();
  });

  it("disables Delete for an unsafe entry and says what to do instead", async () => {
    const user = userEvent.setup();
    serve([scheduled, unsafe]);
    mount();
    const row = (await screen.findByText("backup-link")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Unsafe entry")).toBeVisible();
    expect(
      within(row).getByText(
        "This is not a backup directory (for example a link or a file). Remove it on the host.",
      ),
    ).toBeVisible();
    const remove = within(row).getByRole("button", { name: "Delete backup" });
    expect(remove).toBeDisabled();
    await user.hover(remove.parentElement as HTMLElement);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/Remove it on the host/);
    const valid = screen.getByText("backup-scheduled").closest("tr") as HTMLElement;
    expect(within(valid).getByRole("button", { name: "Delete backup" })).toBeEnabled();
  });

  it.each([
    [1, "1 backup entry could not be validated"],
    [3, "3 backup entries could not be validated"],
  ])("counts %i entries that could not be validated", async (count, text) => {
    serve([scheduled], { invalidEntryCount: count });
    mount();
    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.queryByText("English diagnostic the page does not show")).toBeNull();
  });

  it("says where backups are stored in words, not as the store's identifier", async () => {
    serve([scheduled]);
    mount();
    expect(
      await screen.findByText("Backup storage: managed by the operations agent"),
    ).toBeVisible();
    expect(screen.queryByText(/ops-agent-managed/)).toBeNull();
  });

  it("shows when a backup expires beside its creation time", async () => {
    serve([scheduled]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(within(row).getByText(/^Expires /)).toBeVisible();
  });

  it("keeps the row actions in a column that stays in view while the table scrolls", async () => {
    serve([scheduled]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    const cell = within(row).getByRole("button", { name: "Restore backup" }).closest("td");
    expect(cell).not.toBeNull();
    expect(getComputedStyle(cell as HTMLElement).position).toBe("sticky");
  });

  it("lists backups as cards with their actions on a narrow screen", async () => {
    const user = userEvent.setup();
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      serve([scheduled, unsafe]);
      mount();
      const card = (await screen.findByText("backup-scheduled")).closest("li") as HTMLElement;
      expect(screen.queryByRole("table")).toBeNull();
      expect(within(card).getByText("Scheduled")).toBeVisible();
      expect(within(card).getByText(/^Verified /)).toBeVisible();
      expect(within(card).getByRole("button", { name: "Delete backup" })).toBeEnabled();
      const broken = screen.getByText("backup-link").closest("li") as HTMLElement;
      expect(within(broken).getByRole("button", { name: "Delete backup" })).toBeDisabled();
      await user.click(within(card).getByRole("button", { name: "Restore backup" }));
      expect(await screen.findByRole("dialog")).toBeVisible();
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it("notes import leftovers under the table", async () => {
    serve([scheduled], { importLeftovers: [".import-123"] });
    mount();
    expect(
      await screen.findByText(/An interrupted import left a directory: \.import-123\. The next/),
    ).toBeVisible();
  });

  it("explains a store that cannot be listed instead of a load failure", async () => {
    serve(null, {
      statusBody: {
        ...status,
        inventoryAvailable: false,
        lastSucceededAt: null,
        lastInstanceBackupAt: null,
        count: null,
        totalBytes: null,
        verifying: null,
      },
    });
    mount();
    expect(await screen.findByText(/The backup store cannot be listed right now/)).toBeVisible();
    expect(screen.getByText("Daily at 04:23 UTC")).toBeVisible();
    expect(screen.queryByText("Failed to load backups.")).toBeNull();
  });

  it("offers the restore dialog with the backup's services", async () => {
    const user = userEvent.setup();
    serve([scheduled]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Restore backup" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("checkbox", { name: /postgis/ })).toBeChecked();
  });

  it.each([
    "A scheduled backup is running; try again when it has finished",
    "An update to 2026.12.1 is open. Finish it or return to 2026.11.1 first.",
  ])("keeps the delete dialog open and shows the refusal %j inline", async (error) => {
    const user = userEvent.setup();
    serve([scheduled], {
      deleteResponse: () => Response.json({ error, jobId: "job-busy" }, { status: 409 }),
    });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Delete backup" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await within(dialog).findByText(error)).toBeVisible();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeEnabled();
  });

  it("warns before a download that would not be encrypted, then hands it to the browser", async () => {
    const user = userEvent.setup();
    serve([scheduled], { recipients: [] });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    const button = within(row).getByRole("button", { name: "Download backup" });
    await vi.waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/so this file is not encrypted/)).toBeVisible();
    expect(download.navigate).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Download" }));
    expect(download.navigate).toHaveBeenCalledWith(
      "http://test.local/api/admin/services/backups/backup-scheduled/download",
      "download",
    );
  });

  it("downloads an encrypted backup without the warning", async () => {
    const user = userEvent.setup();
    serve([scheduled], { recipients: [RECIPIENT] });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    const button = within(row).getByRole("button", { name: "Download backup" });
    await vi.waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    await vi.waitFor(() =>
      expect(download.navigate).toHaveBeenCalledWith(
        "http://test.local/api/admin/services/backups/backup-scheduled/download",
        "download",
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("warns when the recipients cannot be read", async () => {
    const user = userEvent.setup();
    serve([scheduled], { recipients: null });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    const button = within(row).getByRole("button", { name: "Download backup" });
    await vi.waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/The backup recipients could not be read/)).toBeVisible();
    expect(within(dialog).queryByText(/No backup recipients are configured/)).toBeNull();
  });

  it("offers no download until it knows whether the file would be encrypted", async () => {
    serve([scheduled], { recipients: "pending" });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Download backup" })).toBeDisabled();
    expect(within(row).getByRole("button", { name: "Restore backup" })).toBeEnabled();
  });

  it("offers no download of a corrupt entry", async () => {
    serve([missingFile]);
    mount();
    const row = (await screen.findByText("backup-broken")).closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Download backup" })).toBeDisabled();
  });
});

describe("BackupsPage pagination", () => {
  beforeEach(() => {
    serve(makeBackups(60));
  });

  it("shows the next slice when paging forward", async () => {
    const user = userEvent.setup();
    mount();

    await screen.findByText("backup-059");
    expect(screen.getAllByText(/^backup-\d{3}$/)).toHaveLength(25);
    expect(screen.queryByText("backup-034")).toBeNull();
    await screen.findByText(/of 60/);
    const nextButton = await screen.findByRole("button", { name: /next page/i });
    await user.click(nextButton);

    // Page 2 = the next 25 newest (indices 34..10). backup-034 now visible,
    // backup-059 gone.
    await screen.findByText("backup-034");
    expect(screen.queryByText("backup-059")).toBeNull();
  });
});
