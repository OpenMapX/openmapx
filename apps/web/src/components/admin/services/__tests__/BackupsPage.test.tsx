// @vitest-environment jsdom

import type {
  AdminBackupStatus,
  AdminServiceBackup,
  AdminServiceBackups,
} from "@openmapx/core/api-contracts";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createQueryWrapper, render, screen, userEvent, within } from "@/test";
import { createNativeShellScope, NATIVE_SHELL_HELLO_PAYLOAD } from "@/test/nativeShell";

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
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";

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
    deleteResponse = () => Response.json({ ok: true }),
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
    if (init?.method === "DELETE" && url.pathname.endsWith("/copy")) return deleteResponse();
    if (url.pathname.startsWith("/api/admin/jobs/"))
      return Response.json({ error: "Not found" }, { status: 404 });
    if (url.pathname === "/api/admin/services/backups/status") return statusResponse();
    if (url.pathname === "/api/admin/services/backups")
      return backups
        ? Response.json({
            backups,
            warnings: invalidEntryCount ? ["English diagnostic the page does not show"] : [],
            invalidEntryCount,
            root: "host-managed",
            importLeftovers,
            retentionDays,
            target,
          })
        : Response.json({ error: "Internal Server Error" }, { status: 500 });
    if (url.pathname === "/api/admin/settings") return Response.json({ groups: [] });
    return Response.json({ error: "No fixture" }, { status: 404 });
  });
}

function mount(wrap: (page: ReactNode) => ReactNode = (page) => page) {
  return render(
    wrap(
      <AdminJobEffectsProvider>
        <BackupsPage />
      </AdminJobEffectsProvider>,
    ),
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

  it("names the host command and offers no create, test, delete or prune", async () => {
    serve([scheduled, unsafe]);
    mount();
    const row = (await screen.findByText("backup-link")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Unsafe entry")).toBeVisible();
    expect(
      within(row).getByText(
        "This is not a backup directory (for example a link or a file). Remove it on the host.",
      ),
    ).toBeVisible();
    const line = screen.getByText(/^Create, test, delete and prune local backups on the host with/);
    expect(line).toBeVisible();
    expect(within(line).getByText("openmapx backup")).toBeVisible();
    for (const name of [/^Create backup/, /^Delete backup/, /^Test restore/, /prune/i])
      expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /Backup name/ })).toBeNull();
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
    expect(await screen.findByText("Backup storage on the host")).toBeVisible();
    expect(screen.queryByText(/host-managed/)).toBeNull();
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
      .getByRole("button", { name: "Restore instructions: backup-scheduled" })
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
      expect(within(card).getByRole("button", { name: /^Download backup: / })).toBeVisible();
      await user.click(within(card).getByRole("button", { name: /^Restore instructions: / }));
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
    expect(await screen.findByText(/The local backup directory is unavailable/)).toBeVisible();
    expect(screen.getByText("Daily at 04:23 UTC")).toBeVisible();
    expect(screen.queryByText("Failed to load backups.")).toBeNull();
  });

  it("previews a host restore with the backup's services and requests nothing", async () => {
    const user = userEvent.setup();
    serve([scheduled]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: /^Restore instructions: / }));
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
    expect(within(row).getByRole("button", { name: /^Restore instructions: / })).toBeDisabled();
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

  it.each(["ios", "android"])(
    "offers no download in the iPhone app, nor before the app says which one it is: %s",
    async (platform) => {
      let answer = (_: object) => {};
      const shell = createNativeShellScope(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      serve([scheduled]);
      mount((page) => (
        <MobileRuntimeProvider webBuildId="web-build-1" scope={shell.scope}>
          {page}
        </MobileRuntimeProvider>
      ));
      const button = await screen.findByRole("button", { name: /^Download backup: / });
      expect(await screen.findByLabelText("Download backup")).toContainElement(button);
      expect(button).toBeDisabled();
      expect(screen.queryByText(/iPhone app/)).toBeNull();
      expect(screen.getByRole("button", { name: /^Restore instructions: / })).toBeEnabled();

      await act(async () => answer({ ...NATIVE_SHELL_HELLO_PAYLOAD, platform }));
      if (platform === "android") {
        expect(button).toBeEnabled();
        expect(screen.queryByText(/iPhone app/)).toBeNull();
      } else {
        expect(button).toBeDisabled();
        expect(screen.getByText(/iPhone app can’t save backups/)).toBeVisible();
        expect(screen.getByLabelText(/iPhone app can’t save backups/)).toContainElement(button);
      }
    },
  );

  it("blocks both exports while status is pending even with a listed target", async () => {
    serve([scheduled], {
      target: targetListing,
      statusResponse: () => new Promise<Response>(() => {}),
    });
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: /^Download backup: / })).toBeDisabled();
    expect(within(row).getByRole("button", { name: /^Copy off-host now: / })).toBeDisabled();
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
    expect(screen.queryByText(/BACKUP_RECIPIENTS/)).toBeNull();
  });

  it("offers no download of a corrupt entry", async () => {
    serve([missingFile]);
    mount();
    const row = (await screen.findByText("backup-broken")).closest("tr") as HTMLElement;
    expect(within(row).getByRole("button", { name: /^Download backup: / })).toBeDisabled();
  });
});

describe("BackupsPage row actions and checks", () => {
  it("names the backup filter and separates the tested backup from the latest instance", async () => {
    serve([scheduled], {
      statusBody: {
        ...status,
        lastRestoreTest: {
          at: "2026-12-01T04:23:00.000Z",
          backup: "backup-older",
          durationMs: 2000,
          skipped: null,
          ok: true,
          reason: null,
          message: null,
        },
      },
    });
    mount();
    expect(await screen.findByRole("combobox", { name: "Backup status filter" })).toBeVisible();
    const summary = await screen.findByRole("region", { name: "Backup status" });
    expect(summary).toHaveTextContent("backup-older");
    expect(
      await within(summary).findByText(
        "This test does not establish whether backup-scheduled can be restored.",
      ),
    ).toBeVisible();
    expect(
      screen
        .getByRole("table")
        .compareDocumentPosition(screen.getByRole("heading", { name: "Backup maintenance" })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("orders the row's actions download, copy, restore", async () => {
    serve([scheduled]);
    mount();
    const row = (await screen.findByText("backup-scheduled")).closest("tr") as HTMLElement;
    expect(
      within(row)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(
      ["Download backup", "Copy off-host now", "Restore instructions"].map(
        (label) => `${label}: backup-scheduled`,
      ),
    );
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
    expect(screen.getByText(/No off-host target is set up, so backups exist only/)).toBeVisible();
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
    "blocks exports but keeps recovery on the host with encryption %s",
    async (encryption) => {
      serve([localOnly], withTarget({}, { encryption }));
      mount();
      await screen.findByRole("region", { name: "Backup status" });
      const row = (await screen.findByText("backup-local-only")).closest("tr") as HTMLElement;
      const downloadButton = within(row).getByRole("button", { name: /^Download backup: / });
      const copyButton = within(row).getByRole("button", { name: /^Copy off-host now: / });
      expect(downloadButton).toBeDisabled();
      expect(copyButton).toBeDisabled();
      expect(screen.getByText(/BACKUP_RECIPIENTS/)).toHaveTextContent("infra/docker/.env");
      expect(screen.getByText(/local backups and recovery/i)).toBeVisible();
      expect(within(section()).getByText(/configured target is Example Storage/)).toBeVisible();
      expect(within(section()).getByRole("link", { name: "Target settings" })).toBeVisible();
      expect(within(row).getByRole("button", { name: /^Restore instructions: / })).toBeEnabled();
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

  it("keeps the delete dialog open and shows the target's refusal inline", async () => {
    const user = userEvent.setup();
    const error = "Access denied";
    serve([copied], {
      ...withTarget(),
      deleteResponse: () => Response.json({ error }, { status: 502 }),
    });
    mount();
    await screen.findByRole("region", { name: "Off-host copies" });
    await user.click(
      await within(section()).findByRole("button", {
        name: "Delete the copy of backup-gone-here on the target",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(
      await within(dialog).findByText(`No copy was deleted before this failure: ${error}`),
    ).toBeVisible();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(within(dialog).getByRole("button", { name: "Delete" })).toBeEnabled();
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
        path: "/api/admin/services/backups/backup-scheduled/copy",
        body: undefined,
      },
      {
        method: "DELETE",
        path: "/api/admin/services/backups/backup-gone-here/copy",
        body: undefined,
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
