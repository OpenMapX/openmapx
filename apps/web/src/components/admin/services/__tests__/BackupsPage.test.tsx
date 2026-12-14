// @vitest-environment jsdom

import type {
  AdminBackupStatus,
  AdminServiceBackup,
  AdminServiceBackups,
} from "@openmapx/core/api-contracts";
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
  verifyWeekly: true,
  lastRestoreTest: null,
  verification: null,
  count: 2,
  totalBytes: 4096,
  inventoryAvailable: true,
  newestOffHostCopyAt: null,
  encryption: "on",
  target: null,
};

type TargetStatus = NonNullable<AdminBackupStatus["target"]>;
const targetStatus: TargetStatus = {
  id: "backup-target-s3",
  label: "Example Storage",
  prefix: "openmapx/",
  state: "listed",
  error: null,
  copyCount: 2,
  lifecycleRule: "present",
  refusal: null,
  expiryDays: 31,
  copiesNeedingRemovedKey: null,
  unreadable: [],
  lastCopy: null,
  lastRetention: null,
};
const targetCopy = (name: string) => ({
  name,
  createdAt: "2026-12-01T04:23:00.000Z",
  expiresAt: "2026-12-31T04:23:00.000Z",
  scope: "instance",
  purpose: "scheduled" as const,
  sizeBytes: 2048,
  encrypted: true,
});
const targetListing: NonNullable<AdminServiceBackups["target"]> = {
  id: "backup-target-s3",
  label: "Example Storage",
  state: "listed",
  error: null,
  copies: [targetCopy("backup-scheduled"), targetCopy("backup-gone-here")],
};
const withTarget = (
  overrides: Partial<TargetStatus> = {},
  extra: Partial<AdminBackupStatus> = {},
) => ({
  statusBody: {
    ...status,
    newestOffHostCopyAt: "2026-12-01T04:23:00.000Z",
    target: { ...targetStatus, ...overrides },
    ...extra,
  },
  target: targetListing,
});

/** The requests the page sent that change something, with their bodies. */
const mutations: Array<{ method: string; path: string; body: unknown }> = [];

function serve(
  backups: AdminServiceBackup[] | null,
  {
    statusBody = status,
    importLeftovers = [] as string[],
    retentionDays = 30 as number | null,
    invalidEntryCount = 0,
    deleteResponse = () => Response.json({ ok: true, jobId: "delete-job" }),
    verifyResponse = () => Response.json({ ok: true, jobId: "verify-job" }),
    statusResponse = (): Response | Promise<Response> => Response.json(statusBody),
    target = null as AdminServiceBackups["target"],
  } = {},
) {
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (init?.method && init.method !== "GET")
      mutations.push({
        method: init.method,
        path: url.pathname,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
    if (init?.method === "POST" && url.pathname.endsWith("/copy"))
      return Response.json({ ok: true, jobId: "copy-job" });
    if (init?.method === "POST" && url.pathname.endsWith("/verify")) return verifyResponse();
    if (init?.method === "POST" && url.pathname === "/api/admin/services/backups")
      return Response.json({ ok: true, jobId: "create-job" });
    if (init?.method === "DELETE" && url.pathname.startsWith("/api/admin/services/backups/"))
      return deleteResponse();
    if (url.pathname.startsWith("/api/admin/jobs/"))
      return Response.json({ error: "Not found" }, { status: 404 });
    if (url.pathname === "/api/admin/services/backups/status") return statusResponse();
    if (url.pathname === "/api/admin/services/backups")
      return backups
        ? Response.json({
            backups,
            warnings: invalidEntryCount ? ["English diagnostic the page does not show"] : [],
            invalidEntryCount,
            root: "ops-agent-managed",
            importLeftovers,
            retentionDays,
            target,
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
  download.navigate.mockClear();
  mutations.length = 0;
});

describe("BackupsPage", () => {
  it("shows the applied host limit at the retention link without an editor", async () => {
    serve([scheduled], { retentionDays: 14 });
    mount();
    const policy = await screen.findByRole("region", { name: "Maximum backup age" });
    expect(policy).toHaveAttribute("id", "backup-retention");
    expect(await within(policy).findByText("14 days")).toBeVisible();
    expect(policy).toHaveTextContent("RETENTION_BACKUP_DAYS");
    expect(policy.querySelector("input,button,select,textarea")).toBeNull();
  });
  it.each([null, 14])(
    "does not claim a host limit for an unavailable inventory (%s)",
    async (retentionDays) => {
      serve([scheduled], { retentionDays, statusBody: { ...status, inventoryAvailable: false } });
      mount();
      await screen.findByText("Scheduled");
      const policy = await screen.findByRole("region", { name: "Maximum backup age" });
      expect(policy).toHaveTextContent("Unavailable");
      expect(policy).not.toHaveTextContent(/\d+ days/);
    },
  );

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
    const remove = within(row).getByRole("button", { name: /^Delete backup: / });
    expect(remove).toBeDisabled();
    await user.hover(remove.parentElement as HTMLElement);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/Remove it on the host/);
    const valid = screen.getByText("backup-scheduled").closest("tr") as HTMLElement;
    expect(within(valid).getByRole("button", { name: /^Delete backup: / })).toBeEnabled();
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
    const cell = within(row)
      .getByRole("button", { name: "Restore on the host: backup-scheduled" })
      .closest("td");
    expect(getComputedStyle(screen.getByRole("table")).tableLayout).toBe("fixed");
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
      expect(within(card).getByRole("button", { name: /^Delete backup: / })).toBeEnabled();
      const broken = screen.getByText("backup-link").closest("li") as HTMLElement;
      expect(within(broken).getByRole("button", { name: /^Delete backup: / })).toBeDisabled();
      await user.click(within(card).getByRole("button", { name: /^Restore on the host: / }));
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

  it("previews a host restore with the backup's services and requests nothing", async () => {
    const user = userEvent.setup();
    serve([scheduled]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: /^Restore on the host: / }));
    const dialog = await screen.findByRole("dialog", { name: "Restore on the host" });
    const list = within(dialog).getByRole("list", { name: "Services this backup can restore" });
    expect(within(list).getByText("postgis")).toBeVisible();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(dialog.querySelector("samp")?.textContent).toBe("backup-scheduled");
    expect(
      within(dialog).getByText(
        (_, element) =>
          element?.tagName === "CODE" &&
          element.textContent === "openmapx backup restore <name> --stop-running",
      ),
    ).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mutations).toEqual([]);
    expect(
      fetchMock.mock.calls.filter(([input]) =>
        /\/restore$|\/api\/admin\/jobs\//.test(new URL(String(input)).pathname),
      ),
    ).toEqual([]);
  });

  it.each([
    ["corrupt", { corrupt: true, corruptReason: "missing_file" }],
    ["expired", { expiresAt: "2026-01-01T00:00:00.000Z" }],
  ] as const)("offers no host restore of a %s backup", async (_kind, extra) => {
    serve([{ ...scheduled, ...extra }]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: /^Restore on the host: / })).toBeDisabled();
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
    await user.click(within(row).getByRole("button", { name: /^Delete backup: / }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await within(dialog).findByText(error)).toBeVisible();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeEnabled();
  });

  it("downloads directly using backup status alone, without a platform request", async () => {
    const user = userEvent.setup();
    serve([scheduled]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    const button = within(row).getByRole("button", { name: /^Download backup: / });
    await vi.waitFor(() => expect(button).toBeEnabled());
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).not.toContain(
      "/api/admin/platform/configuration",
    );
    await user.click(button);
    await vi.waitFor(() =>
      expect(download.navigate).toHaveBeenCalledWith(
        "http://test.local/api/admin/services/backups/backup-scheduled/download",
        "download",
      ),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("blocks both exports while status is pending even with a listed target", async () => {
    serve([scheduled], {
      target: targetListing,
      statusResponse: () => new Promise<Response>(() => {}),
    });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: /^Download backup: / })).toBeDisabled();
    expect(within(row).getByRole("button", { name: /^Copy off-host now: / })).toBeDisabled();
    expect(screen.getByLabelText("Also copy off-host")).toBeDisabled();
    expect(screen.queryByText(/BACKUP_RECIPIENTS/)).toBeNull();
  });

  it("stops offering exports if a status refresh fails without diagnosing missing keys", async () => {
    const user = userEvent.setup();
    serve([scheduled], withTarget());
    mount();
    const button = await screen.findByRole("button", { name: /^Download backup: / });
    await vi.waitFor(() => expect(button).toBeEnabled());
    serve([scheduled], {
      target: targetListing,
      statusResponse: () => Response.json({ error: "Unavailable" }, { status: 503 }),
    });
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(/backup status could not be loaded/i)).toBeVisible();
    expect(button).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Copy off-host now: / })).toBeDisabled();
    expect(screen.getByLabelText("Also copy off-host")).not.toBeChecked();
    expect(screen.queryByText(/BACKUP_RECIPIENTS/)).toBeNull();
  });

  it("offers no download of a corrupt entry", async () => {
    serve([missingFile]);
    mount();
    const row = (await screen.findByText("backup-broken")).closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: /^Download backup: / })).toBeDisabled();
  });
});

describe("BackupsPage restore tests", () => {
  const services: AdminServiceBackup = {
    ...scheduled,
    name: "backup-services",
    createdAt: "2026-11-30T04:23:00.000Z",
    scope: "services",
  };
  const testButton = (row: HTMLElement) =>
    within(row).getByRole("button", { name: /^Test restore now: / });
  const offered = (button: HTMLElement) => expect(button).not.toHaveAttribute("aria-disabled");
  const blocked = (button: HTMLElement, reason: string) => {
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription(reason);
  };

  it("test-restores an instance backup now and offers it for no services backup", async () => {
    const user = userEvent.setup();
    serve([scheduled, services]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    const other = screen.getByText("backup-services").closest("tr") as HTMLElement;
    blocked(testButton(other), "Only an instance backup can be test-restored");
    // A blocked test stays reachable by keyboard, says why, and does nothing when pressed.
    expect(testButton(other)).not.toBeDisabled();
    await user.hover(testButton(other));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Only an instance backup can be test-restored",
    );
    await user.click(testButton(other));
    expect(mutations).toEqual([]);
    await vi.waitFor(() => offered(testButton(row)));
    await user.click(testButton(row));
    await vi.waitFor(() =>
      expect(mutations).toContainEqual({
        method: "POST",
        path: "/api/admin/services/backups/backup-scheduled/verify",
        body: { level: "restore" },
      }),
    );
  });

  it("offers the test again after the server refused it", async () => {
    const user = userEvent.setup();
    serve([scheduled], {
      verifyResponse: () =>
        Response.json({ error: "A copy or restore test is already running" }, { status: 409 }),
    });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    await vi.waitFor(() => offered(testButton(row)));
    await user.click(testButton(row));
    await vi.waitFor(() => expect(mutations).toHaveLength(1));
    await vi.waitFor(() => offered(testButton(row)));
  });

  it("offers no test while a copy runs, and orders the row's actions download, copy, test, restore, delete", async () => {
    serve([scheduled], {
      statusBody: {
        ...status,
        slotHolder: {
          jobId: "copy-job",
          type: "backup.copy.run",
          operation: null,
          status: "running",
          startedAt: "2026-12-01T06:00:00.000Z",
        },
      },
    });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    await vi.waitFor(() => blocked(testButton(row), "A copy or restore test is already running"));
    const labels = within(row)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"));
    const order = [
      "Download backup",
      "Copy off-host now",
      "Test restore now",
      "Restore on the host",
      "Delete backup",
    ].map((label) => labels.indexOf(`${label}: backup-scheduled`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });

  it("marks the backup under test and offers no second test while one runs", async () => {
    serve(
      [scheduled, { ...scheduled, name: "backup-older", createdAt: "2026-11-28T04:23:00.000Z" }],
      {
        statusBody: {
          ...status,
          verifying: true,
          verification: {
            jobId: "verify-job",
            name: "backup-scheduled",
            level: "restore",
            status: "running",
            startedAt: "2026-12-01T06:00:00.000Z",
          },
        },
      },
    );
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(await within(row).findByText("Restore test running")).toBeVisible();
    expect(within(row).getByRole("progressbar", { name: "Restore test running" })).toBeVisible();
    const older = screen.getByText("backup-older").closest("tr") as HTMLElement;
    expect(within(older).queryByText("Restore test running")).toBeNull();
    blocked(testButton(older), "A copy or restore test is already running");
    blocked(testButton(row), "A copy or restore test is already running");
  });

  it("shows each backup's own restore test result in its checks", async () => {
    serve([
      {
        ...scheduled,
        checks: {
          integrity: { at: "2026-12-01T05:00:00.000Z", ok: true },
          restoreTest: {
            at: "2026-12-01T06:00:00.000Z",
            ok: false,
            durationMs: 1000,
            skipped: null,
          },
        },
      },
    ]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(within(row).getByText(/^Restore test failed /)).toBeVisible();
  });

  it("keeps the test action on the cards of a narrow screen", async () => {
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
      serve([scheduled]);
      mount();
      const card = (await screen.findByText("backup-scheduled")).closest("li") as HTMLElement;
      await vi.waitFor(() => expect(testButton(card)).toBeEnabled());
    } finally {
      window.matchMedia = matchMedia;
    }
  });
});

describe("BackupsPage off-host copies", () => {
  const copied: AdminServiceBackup = { ...scheduled, locations: ["local", "target"] };
  const localOnly: AdminServiceBackup = {
    ...scheduled,
    name: "backup-local-only",
    createdAt: "2026-11-30T04:23:00.000Z",
    locations: ["local"],
  };
  const section = () => screen.getByRole("region", { name: "Off-host copies" });

  it("points to the S3 target while none is set up and offers no copy", async () => {
    serve([localOnly]);
    mount();
    const row = (await screen.findByText("backup-local-only")).closest("tr") as HTMLElement;
    expect(within(row).getByText("This host")).toBeVisible();
    expect(within(row).getByRole("button", { name: /^Copy off-host now: / })).toBeDisabled();
    expect(
      within(section()).getByText(/No off-host target is set up, so backups exist only/),
    ).toBeVisible();
    expect(
      within(section()).getByRole("link", { name: "Set up the S3 backup target" }),
    ).toHaveAttribute("href", "/admin/integrations/backup-target-s3");
    expect(screen.queryByLabelText("Also copy off-host")).toBeNull();
  });

  it.each([
    ["foreign", /another instance/i],
    ["incompatibleKeys", /requires different keys/i],
  ] as const)("disables off-host copy and explains why for %s backups", async (flag, reason) => {
    const user = userEvent.setup();
    serve([localOnly, { ...scheduled, [flag]: true }], withTarget());
    mount();
    const eligible = await screen.findByRole("button", {
      name: "Copy off-host now: backup-local-only",
    });
    await vi.waitFor(() => expect(eligible).toBeEnabled());
    const blocked = screen.getByRole("button", { name: "Copy off-host now: backup-scheduled" });
    expect(blocked).toBeDisabled();
    await user.hover(blocked.parentElement as HTMLElement);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(reason);
  });

  it("shows where each backup is kept and copies one off-host now", async () => {
    const user = userEvent.setup();
    serve([copied, localOnly], withTarget());
    mount();
    const row = (await screen.findByText("backup-local-only")).closest("tr") as HTMLElement;
    const both = screen.getByText("backup-scheduled").closest("tr") as HTMLElement;
    expect(within(both).getByText("Off-host")).toBeVisible();
    expect(within(both).getByRole("button", { name: /^Copy off-host now: / })).toBeDisabled();
    await vi.waitFor(() =>
      expect(within(row).getByRole("button", { name: /^Copy off-host now: / })).toBeEnabled(),
    );
    await user.click(within(row).getByRole("button", { name: /^Copy off-host now: / }));
    await vi.waitFor(() =>
      expect(mutations).toContainEqual({
        method: "POST",
        path: "/api/admin/services/backups/backup-local-only/copy",
        body: undefined,
      }),
    );
  });

  it("copies a new backup off-host unless the operator unticks it", async () => {
    const user = userEvent.setup();
    serve([copied], withTarget());
    mount();
    const box = await screen.findByLabelText("Also copy off-host");
    expect(box).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Create backup" }));
    await vi.waitFor(() =>
      expect(mutations.at(-1)).toMatchObject({
        path: "/api/admin/services/backups",
        body: { copyOffHost: true },
      }),
    );
    await user.click(box);
    await user.click(screen.getByRole("button", { name: "Create backup" }));
    await vi.waitFor(() => expect(mutations).toHaveLength(2));
    expect(mutations[1]?.body).toEqual({});
  });

  it("deletes the copies the operator ticks and needs at least one", async () => {
    const user = userEvent.setup();
    serve([copied], withTarget());
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: /^Delete backup: / }));
    const dialog = await screen.findByRole("dialog");
    const local = within(dialog).getByRole("checkbox", { name: "On this host" });
    const offHost = within(dialog).getByRole("checkbox", {
      name: "On the off-host target (Example Storage)",
    });
    expect(local).toBeChecked();
    expect(offHost).toBeChecked();
    await user.click(local);
    await user.click(offHost);
    expect(within(dialog).getByText("Choose at least one place.")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeDisabled();
    await user.click(offHost);
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() =>
      expect(mutations).toContainEqual({
        method: "DELETE",
        path: "/api/admin/services/backups/backup-scheduled",
        body: { locations: ["target"] },
      }),
    );
  });

  it("asks nothing about locations for a backup without an off-host copy and deletes it locally", async () => {
    const user = userEvent.setup();
    serve([localOnly], withTarget());
    mount();
    const row = (await screen.findByText("backup-local-only")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: /^Delete backup: / }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(mutations).toHaveLength(1));
    expect(mutations[0]?.body).toEqual({ locations: ["local"] });
  });

  it("states the target, the checked rule and the newest copy", async () => {
    serve([copied], withTarget());
    mount();
    expect(await screen.findByText(/configured target is Example Storage/)).toBeVisible();
    expect(within(section()).getByText("2 copies of this instance on the target.")).toBeVisible();
    expect(within(section()).getByText(/The bucket's expiry rule was checked/)).toBeVisible();
    expect(
      within(section()).getByText(
        "Expiration: 31 days on prefix openmapx/; abort incomplete multipart uploads after 1 day",
      ),
    ).toBeVisible();
    const strip = screen.getByRole("region", { name: "Backup status" });
    expect(within(strip).getByText("Newest off-host copy")).toBeVisible();
    expect(within(strip).getByText("Checked")).toBeVisible();
    expect(within(strip).getByText("On")).toBeVisible();
    expect(screen.queryByText(/BACKUP_RECIPIENTS/)).toBeNull();
    expect(within(section()).getByRole("link", { name: "Target settings" })).toHaveAttribute(
      "href",
      "/admin/integrations/backup-target-s3",
    );
  });

  it("says why the bucket was refused and which rule it needs", async () => {
    serve(
      [copied],
      withTarget({
        lifecycleRule: "unchecked",
        refusal: "Versioned buckets keep deleted backups; add a rule that expires old versions",
        prefix: "",
      }),
    );
    mount();
    expect(await screen.findByText("The bucket was refused")).toBeVisible();
    expect(
      within(section()).getByText(
        /Nothing is copied until the bucket passes the check: Versioned buckets keep/,
      ),
    ).toBeVisible();
    expect(within(section()).getByText(/on prefix \(the bucket's top level\)/)).toBeVisible();
    const strip = screen.getByRole("region", { name: "Backup status" });
    expect(within(strip).getByText("Bucket refused")).toBeVisible();
  });

  it.each(["off", "unsupported", null] as const)(
    "blocks exports but keeps local creation and recovery with encryption %s",
    async (encryption) => {
      const user = userEvent.setup();
      serve([localOnly], withTarget({}, { encryption }));
      mount();
      await screen.findByRole("region", { name: "Backup status" });
      const row = (await screen.findByText("backup-local-only")).closest("tr") as HTMLElement;
      const downloadButton = within(row).getByRole("button", { name: /^Download backup: / });
      const copyButton = within(row).getByRole("button", { name: /^Copy off-host now: / });
      expect(downloadButton).toBeDisabled();
      expect(copyButton).toBeDisabled();
      expect(screen.getByLabelText("Also copy off-host")).toBeDisabled();
      expect(screen.getByLabelText("Also copy off-host")).not.toBeChecked();
      expect(screen.getByText(/BACKUP_RECIPIENTS/)).toHaveTextContent("infra/docker/.env");
      expect(screen.getByText(/local backups and recovery/i)).toBeVisible();
      expect(within(section()).getByText(/configured target is Example Storage/)).toBeVisible();
      expect(within(section()).getByRole("link", { name: "Target settings" })).toBeVisible();
      expect(within(row).getByRole("button", { name: /^Restore on the host: / })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: "Create backup" }));
      await vi.waitFor(() =>
        expect(mutations).toEqual([
          { method: "POST", path: "/api/admin/services/backups", body: {} },
        ]),
      );
    },
  );

  it("reports a failed copy, removed keys and unreadable copies", async () => {
    serve(
      [copied],
      withTarget({
        lastCopy: {
          jobId: "job-copy",
          name: "backup-scheduled",
          outcome: "failed",
          at: "2026-12-01T05:00:00.000Z",
          error: "Access denied",
        },
        copiesNeedingRemovedKey: { count: 2, until: "2026-12-31T04:23:00.000Z" },
        unreadable: [{ object: "x.broken.omxbackup.json", reason: "Backup sidecar is not JSON" }],
      }),
    );
    mount();
    expect(
      await within(await screen.findByRole("region", { name: "Off-host copies" })).findByText(
        /The last copy of backup-scheduled failed on .*: Access denied/,
      ),
    ).toBeVisible();
    expect(within(section()).getByText(/2 copies still need a removed key until/)).toBeVisible();
    expect(within(section()).getByText(/1 copy on the target could not be read/)).toBeVisible();
    expect(
      within(section()).getByText("x.broken.omxbackup.json: Backup sidecar is not JSON"),
    ).toBeVisible();
  });

  it("keeps a distinct off-host backup visible when a local backup uses the same name", async () => {
    serve([{ ...scheduled, locations: ["local"] }], withTarget());
    mount();
    await screen.findByRole("region", { name: "Off-host copies" });
    expect(
      await within(section()).findByRole("button", {
        name: "Delete the copy of backup-scheduled on the target",
      }),
    ).toBeVisible();
  });

  it("lists copies only on the target and deletes all of this instance's copies there", async () => {
    const user = userEvent.setup();
    serve([copied], withTarget());
    mount();
    await screen.findByRole("region", { name: "Off-host copies" });
    expect(await within(section()).findByText("Only on the target")).toBeVisible();
    expect(within(section()).getByText("backup-gone-here")).toBeVisible();
    expect(
      within(section()).getByRole("button", {
        name: "Delete the copy of backup-gone-here on the target",
      }),
    ).toBeEnabled();
    await user.click(
      within(section()).getByRole("button", {
        name: "Delete this instance's copies on the target",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(/all 2 copies of this instance on Example Storage/),
    ).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(mutations).toHaveLength(2));
    expect(mutations).toEqual([
      {
        method: "DELETE",
        path: "/api/admin/services/backups/backup-scheduled",
        body: { locations: ["target"] },
      },
      {
        method: "DELETE",
        path: "/api/admin/services/backups/backup-gone-here",
        body: { locations: ["target"] },
      },
    ]);
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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
