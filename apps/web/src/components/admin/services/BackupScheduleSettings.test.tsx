// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminDraftContext } from "@/lib/admin/AdminDraftProvider";
import { AdminDraftStore } from "@/lib/admin/adminDraftStore";
import { act, cleanup, createQueryWrapper, render, screen } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));
// The schedule comes from the fixture.
vi.mock("@openmapx/core", async () => ({
  ...(await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core")),
  authClient: { useSession: () => ({ data: null }), admin: {} },
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { BackupScheduleSettings } from "./BackupScheduleSettings";

const setting = (key: string, type: string, value: unknown) => ({
  group: "backups",
  key,
  label: key,
  type,
  secret: false,
  value,
  source: "default",
  envOverride: false,
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

describe("BackupScheduleSettings", () => {
  it("waits for the backup list before focusing a direct link to the applied age", async () => {
    fetchMock.mockImplementation(async () => Response.json({ groups: [] }));
    const previous = window.location.href;
    window.history.replaceState(null, "", "#backup-retention");
    try {
      const view = render(<BackupScheduleSettings inventoryLoading />, {
        wrapper: createQueryWrapper(),
      });
      await screen.findByText("Backup schedule unavailable.");
      const policy = screen.getByRole("region", { name: "Maximum backup age" });
      expect(policy).not.toHaveFocus();
      expect(policy).not.toHaveTextContent("Unavailable");
      expect(policy).toHaveAttribute("aria-busy", "true");
      view.rerender(<BackupScheduleSettings retentionDays={14} />);
      expect(policy).toHaveFocus();
      expect(policy).not.toHaveAttribute("aria-busy", "true");
      expect(policy).toHaveTextContent("14 days");
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("focuses the age on a hash change after the schedule is visible", async () => {
    fetchMock.mockImplementation(async () => Response.json({ groups: [] }));
    const previous = window.location.href;
    try {
      render(<BackupScheduleSettings retentionDays={30} />, { wrapper: createQueryWrapper() });
      await screen.findByText("Backup schedule unavailable.");
      const policy = screen.getByRole("region", { name: "Maximum backup age" });
      expect(policy).not.toHaveFocus();
      window.history.replaceState(null, "", "#backup-retention");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      expect(policy).toHaveFocus();
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("shows the five host settings without controls even if a response omits the lock", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({
        groups: [
          {
            id: "backups",
            label: "Backups",
            settings: [
              setting("backups.scheduleEnabled", "boolean", true),
              setting("backups.scheduleTime", "string", ""),
              setting("backups.keepLocal", "number", 3),
              setting("backups.keepOffHost", "number", 14),
              setting("backups.verifyWeekly", "boolean", true),
            ],
          },
          {
            id: "auth",
            label: "Authentication",
            settings: [
              { ...setting("auth.passwordMinLength", "number", 12), group: "auth" },
              { ...setting("auth.allowSignup", "boolean", true), group: "auth" },
            ],
          },
        ],
      }),
    );
    render(<BackupScheduleSettings />, { wrapper: createQueryWrapper() });
    expect(await screen.findByText("Daily backup")).toBeVisible();
    expect(screen.getByText("Schedule and retention")).toBeVisible();
    for (const label of [
      "Daily backup",
      "Backup time (UTC)",
      "Daily backups kept on this host",
      "Daily backups kept off the host",
      "Weekly restore test",
    ])
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    expect(screen.getByText(/infra\/docker\/.env/)).toBeVisible();
    expect(screen.getByText(/04:00.*04:59/)).toBeVisible();
    expect(screen.getByText("3")).toBeVisible();
    expect(screen.getByText("14")).toBeVisible();
    expect(screen.getAllByText("On")).toHaveLength(2);
    expect(document.querySelector("input, button, select, textarea")).toBeNull();
    expect(screen.queryByText("auth.allowSignup")).toBeNull();
    expect(document.body).not.toHaveTextContent(/applies once an off-host target is set up/);
  });

  it("says the off-host count applies once a target is set up, when none is", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({
        groups: [
          {
            id: "backups",
            label: "Backups",
            settings: [
              setting("backups.scheduleEnabled", "boolean", false),
              setting("backups.scheduleTime", "string", "21:45"),
              setting("backups.verifyWeekly", "boolean", false),
              setting("backups.keepLocal", "number", 3),
              setting("backups.keepOffHost", "number", 14),
            ],
          },
        ],
      }),
    );
    render(<BackupScheduleSettings targetConfigured={false} />, {
      wrapper: createQueryWrapper(),
    });
    expect(
      await screen.findByText(/This applies once an off-host target is set up\./),
    ).toBeVisible();
    expect(screen.getAllByText("Off")).toHaveLength(2);
    expect(screen.getByText("21:45")).toBeVisible();
  });

  it("switches the committed schedule when access changes without remounting", async () => {
    const store = new AdminDraftStore();
    const response = (time: string) =>
      Response.json({
        groups: [
          {
            id: "backups",
            label: "Backups",
            settings: [
              setting("backups.scheduleEnabled", "boolean", true),
              setting("backups.scheduleTime", "string", time),
              setting("backups.keepLocal", "number", 3),
              setting("backups.keepOffHost", "number", 14),
              setting("backups.verifyWeekly", "boolean", false),
            ],
          },
        ],
      });
    fetchMock
      .mockImplementationOnce(async () => response("16:12"))
      .mockImplementationOnce(async () => response("03:45"));
    render(
      <AdminDraftContext.Provider value={store}>
        <BackupScheduleSettings retentionDays={1} />
      </AdminDraftContext.Provider>,
      { wrapper: createQueryWrapper() },
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText("1 day")).toBeNull();
    const owner = { apiUrl: "http://test.local", actorId: "first", role: "admin" };
    act(() => store.bind(owner));
    expect(await screen.findByText("16:12")).toBeVisible();
    expect(screen.getByText("1 day")).toBeVisible();
    act(() => store.bind({ ...owner, actorId: "second" }));
    expect(screen.queryByText("16:12")).toBeNull();
    expect(await screen.findByText("03:45")).toBeVisible();
    act(() => store.observeSession({ data: null, isPending: false }));
    expect(screen.queryByText("03:45")).toBeNull();
    expect(screen.queryByText("1 day")).toBeNull();
    expect(screen.getByText("Backup schedule unavailable.")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not invent defaults when the host settings cannot be read", async () => {
    fetchMock.mockImplementation(async () => Response.json({ groups: [] }));
    render(<BackupScheduleSettings />, { wrapper: createQueryWrapper() });
    expect(await screen.findByText("Backup schedule unavailable.")).toBeVisible();
    expect(screen.queryByText("On")).toBeNull();
    expect(screen.queryByText("14")).toBeNull();
  });
});
