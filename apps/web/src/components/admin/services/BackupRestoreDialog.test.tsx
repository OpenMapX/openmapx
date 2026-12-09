// @vitest-environment jsdom

import type { AdminServiceBackup } from "@openmapx/core/api-contracts";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import { cleanup, createQueryWrapper, render, screen, userEvent, waitFor } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));
const toast = vi.fn();
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => toast }));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { BackupRestoreDialog } from "./BackupRestoreDialog";

const noop = () => {};

function backupWith(serviceIds: string[], extra: Partial<AdminServiceBackup> = {}) {
  return {
    name: "backup-1",
    createdAt: "2026-12-01T04:23:00.000Z",
    purpose: "manual",
    scope: "services",
    restorable: true,
    components: serviceIds.map((serviceId) =>
      serviceId === "postgis"
        ? { kind: "database", serviceId, sizeBytes: 2048 }
        : { kind: "volume", serviceId, volumeId: `${serviceId}-data`, sizeBytes: 1024 },
    ),
    serviceCount: serviceIds.length,
    volumeCount: serviceIds.length,
    totalBytes: 1024 * serviceIds.length,
    ...extra,
  } satisfies AdminServiceBackup;
}

function instanceBackup(): AdminServiceBackup {
  const backup = backupWith(["postgis", "valhalla"], { scope: "instance", purpose: "scheduled" });
  return {
    ...backup,
    components: [
      ...backup.components,
      { kind: "recovery-kit", sizeBytes: 512 },
      { kind: "extension-state", sizeBytes: 256 },
    ],
  };
}

let restoreResponse: () => Response;
function lastRestoreBody() {
  const call = fetchMock.mock.calls.findLast(([input]) =>
    new URL(String(input)).pathname.endsWith("/restore"),
  );
  return call ? JSON.parse(String((call[1] as RequestInit).body)) : undefined;
}

let wrapper: ({ children }: { children: ReactNode }) => ReactNode;
beforeEach(() => {
  const Query = createQueryWrapper();
  wrapper = ({ children }) => (
    <Query>
      <AdminJobEffectsProvider>{children}</AdminJobEffectsProvider>
    </Query>
  );
  restoreResponse = () => Response.json({ ok: true, jobId: "restore-job" });
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/restore")) return restoreResponse();
    if (url.pathname.startsWith("/api/admin/jobs/"))
      return Response.json({ error: "Not found" }, { status: 404 });
    throw new Error(`Unexpected request ${url.pathname}`);
  });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  toast.mockReset();
});

describe("BackupRestoreDialog", () => {
  it("restores the chosen components only", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <BackupRestoreDialog backup={backupWith(["postgis", "traefik"])} open onClose={onClose} />,
      { wrapper },
    );
    await user.click(screen.getByRole("checkbox", { name: /traefik/ }));
    await user.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(lastRestoreBody()).toEqual({ serviceIds: ["postgis"], stopRunning: false });
    expect(toast).toHaveBeenCalledWith("Restore queued for backup-1 (restore-job)");
  });

  it("never offers the recovery kit or the extension state", () => {
    render(<BackupRestoreDialog backup={instanceBackup()} open onClose={noop} />, { wrapper });
    expect(screen.queryByRole("checkbox", { name: /recovery kit|extension state/i })).toBeNull();
    expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("checked"))).toHaveLength(
      2,
    );
    expect(
      screen.getByText("The recovery kit and the extension state are not restored from here."),
    ).toBeVisible();
  });

  it("names each service's database and volumes", () => {
    render(
      <BackupRestoreDialog backup={backupWith(["postgis", "traefik"])} open onClose={noop} />,
      { wrapper },
    );
    expect(screen.getByRole("checkbox", { name: /postgis.*Database/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /traefik.*Volume traefik-data/ })).toBeChecked();
  });

  it("sends the stop switch and refuses an empty choice", async () => {
    const user = userEvent.setup();
    render(
      <BackupRestoreDialog backup={backupWith(["postgis", "traefik"])} open onClose={noop} />,
      { wrapper },
    );
    await user.click(screen.getByRole("checkbox", { name: /postgis/ }));
    await user.click(screen.getByRole("checkbox", { name: /traefik/ }));
    expect(screen.getByRole("button", { name: "Restore" })).toBeDisabled();
    expect(screen.getByText("Choose at least one service.")).toBeVisible();
    await user.click(screen.getByRole("checkbox", { name: /traefik/ }));
    await user.click(
      screen.getByLabelText("Stop currently running target services before restore"),
    );
    await user.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() =>
      expect(lastRestoreBody()).toEqual({ serviceIds: ["traefik"], stopRunning: true }),
    );
  });

  it("explains a backup this release cannot restore whole and still offers its services", () => {
    render(
      <BackupRestoreDialog
        backup={backupWith(["postgis"], { restorable: false })}
        open
        onClose={noop}
      />,
      { wrapper },
    );
    expect(screen.getByText(/This release cannot restore the whole backup/)).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /postgis/ })).toBeChecked();
  });

  it.each([
    "A scheduled backup is running; try again when it has finished",
    "An update to 2026.12.1 is open. Finish it or return to 2026.11.1 first.",
  ])("keeps the dialog open and shows the refusal %j", async (error) => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    restoreResponse = () => Response.json({ error, jobId: "job-busy" }, { status: 409 });
    render(<BackupRestoreDialog backup={backupWith(["postgis"])} open onClose={onClose} />, {
      wrapper,
    });
    await user.click(screen.getByRole("button", { name: "Restore" }));
    expect(await screen.findByText(error)).toBeVisible();
    expect(toast).toHaveBeenCalledWith(error, "error");
    expect(onClose).not.toHaveBeenCalled();
  });
});
