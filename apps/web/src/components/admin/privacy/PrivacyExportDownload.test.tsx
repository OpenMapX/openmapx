import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const sdkMocks = vi.hoisted(() => ({ exportCase: vi.fn() }));
type ExportOptions = {
  onByteChunk: (chunk: Uint8Array, signal: AbortSignal) => Promise<void>;
};
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("../users/AdminReauthenticationDialog", async () => {
  const { useEffect } = await import("react");
  return {
    // The ceremony itself is covered elsewhere; here it completes at once.
    AdminReauthenticationDialog: ({
      onCompleted,
    }: {
      onCompleted: (proofs: Array<{ challengeId: string }>) => void;
    }) => {
      useEffect(
        () => onCompleted([{ challengeId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }]),
        [onCompleted],
      );
      return null;
    },
  };
});
vi.mock("@openmapx/core/api-admin-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/api-admin-sdk")>()),
  exportPrivacyAdminCase: sdkMocks.exportCase,
}));

import { PrivacyExportDownload } from "./PrivacyExportDownload";
import { privacyDetail } from "./privacyFixtures.test-support";
import { renderPrivacyComponent } from "./privacyTestClient.test-support";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
});

function exportableDetail() {
  const detail = privacyDetail();
  detail.request.status = "in_progress";
  detail.request.identityMethod = "manual";
  detail.capabilities.export = true;
  detail.capabilities.reasons = {};
  return detail;
}

describe("assisted export download", () => {
  it("stops when the administrator closes the file picker, and lets them save after all", async () => {
    const write = vi.fn(async () => {});
    const picker = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("The user aborted a request.", "AbortError"))
      .mockResolvedValueOnce({
        createWritable: async () => ({ write, close: async () => {}, abort: async () => {} }),
      });
    (window as { showSaveFilePicker?: unknown }).showSaveFilePicker = picker;
    sdkMocks.exportCase.mockImplementation(async (...args: unknown[]) => {
      const options = args[3] as ExportOptions;
      await options.onByteChunk(new Uint8Array([80, 75]), new AbortController().signal);
      return { status: 200 };
    });
    const detail = exportableDetail();
    renderPrivacyComponent(detail, (client) => (
      <PrivacyExportDownload detail={detail} client={client} />
    ));

    fireEvent.click(screen.getByRole("button", { name: "privacyAdmin.workflows.downloadExport" }));
    const save = await screen.findByRole("button", { name: "privacyAdmin.workflows.saveExport" });
    await act(async () => void fireEvent.click(save));
    expect(picker).toHaveBeenCalledTimes(1);
    expect(sdkMocks.exportCase).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "privacyAdmin.workflows.saveExport" }));
    await screen.findByText("privacyAdmin.workflows.exportDownloaded");
    expect(sdkMocks.exportCase).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("names an incomplete privacy setup and links to it", async () => {
    sdkMocks.exportCase.mockResolvedValue({
      status: 503,
      headers: new Headers(),
      data: { error: "Service Unavailable", code: "PRIVACY_CONFIGURATION_INCOMPLETE" },
    });
    const detail = exportableDetail();
    renderPrivacyComponent(detail, (client) => (
      <PrivacyExportDownload detail={detail} client={client} />
    ));

    fireEvent.click(screen.getByRole("button", { name: "privacyAdmin.workflows.downloadExport" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "privacyAdmin.workflows.saveExport" }),
    );

    expect(await screen.findByText("privacyAdmin.workflows.exportSetupIncomplete")).toBeVisible();
    expect(screen.getByRole("link", { name: "privacySetup.navigationLabel" })).toHaveAttribute(
      "href",
      "/admin/privacy-setup",
    );
    expect(screen.queryByText("privacyAdmin.workflows.exportFailed")).toBeNull();
  });

  it("opens the picker in its own click and falls back to a browser download when it is refused", async () => {
    const picker = vi.fn(async () => {
      throw new DOMException("No user activation", "SecurityError");
    });
    (window as { showSaveFilePicker?: unknown }).showSaveFilePicker = picker;
    sdkMocks.exportCase.mockImplementation(async (...args: unknown[]) => {
      const headers = args[2] as Record<string, string>;
      const options = args[3] as ExportOptions;
      expect(headers["x-admin-reauth-proof"]).toBe("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
      await options.onByteChunk(new Uint8Array([80, 75]), new AbortController().signal);
      return { status: 200 };
    });
    const createObjectURL = vi.fn(() => "blob:export");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const detail = exportableDetail();
    renderPrivacyComponent(detail, (client) => (
      <PrivacyExportDownload detail={detail} client={client} />
    ));

    fireEvent.click(screen.getByRole("button", { name: "privacyAdmin.workflows.downloadExport" }));
    const save = await screen.findByRole("button", { name: "privacyAdmin.workflows.saveExport" });
    // Nothing is fetched or picked before the explicit save click.
    expect(picker).not.toHaveBeenCalled();
    expect(sdkMocks.exportCase).not.toHaveBeenCalled();
    fireEvent.click(save);

    await screen.findByText("privacyAdmin.workflows.exportDownloaded");
    expect(picker).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ suggestedName: `openmapx-data-export-${detail.request.id}.zip` }),
    );
    expect(screen.getByText("privacyAdmin.workflows.exportInBrowser")).toBeVisible();
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
  });
});
