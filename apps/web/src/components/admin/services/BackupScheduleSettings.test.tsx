// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, render, screen } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));
// The editor's settings answer comes from the fixture, not a live session.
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
  it("edits the five backup settings, the weekly restore test among them, and nothing else", async () => {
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
    expect(await screen.findByText("Schedule and retention")).toBeVisible();
    for (const label of [
      "Daily backup",
      "Backup time (UTC)",
      "Daily backups kept on this host",
      "Daily backups kept off the host",
      "Weekly restore test",
    ])
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    expect(
      screen.getByText(/How many daily backups the off-host target keeps; older ones are deleted/),
    ).toBeVisible();
    expect(document.body).not.toHaveTextContent(/Not used by this release yet/);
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
  });
});
