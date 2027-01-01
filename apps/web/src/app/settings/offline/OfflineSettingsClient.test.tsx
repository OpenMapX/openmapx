import { locks } from "node:worker_threads";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, userEvent, waitFor, within } from "@/test";
import en from "../../../../../../packages/i18n/locales/en.json";

const mocks = (
  vi as unknown as {
    hoisted<T>(factory: () => T): T;
  }
).hoisted(() => {
  const api = {
    capability: vi.fn(),
    prepare: vi.fn(),
    getJob: vi.fn(),
    openArchive: vi.fn(),
  };
  const storage = {
    list: vi.fn(),
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    openPartial: vi.fn(),
    finalize: vi.fn(),
    openReady: vi.fn(),
    estimate: vi.fn(),
  };
  return {
    place: vi.fn(),
    regionSearch: vi.fn(),
    api,
    storage,
    downloadOfflinePackage: vi.fn(),
    prepareOfflineNames: vi.fn(),
    deleteStoredNames: vi.fn(),
    deleteGlyphs: vi.fn(),
    notify: vi.fn(),
    exclude: vi.fn(),
    requestPersistentStorage: vi.fn(),
    setRecentMapDataCacheEnabled: vi.fn(),
    session: { data: { user: { id: "user-a" } } as unknown, isPending: false },
  };
});

vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useAutocomplete: () => mocks.regionSearch(),
  useDebounce: (value: string) => value,
  usePlaceDetails: () => ({ data: mocks.place() }),
  useSession: () => mocks.session,
}));

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({
    apiUrl: "https://api.example",
    styleProvider: "openmapx",
  }),
}));

vi.mock("@/lib/map", () => ({ loadOpenMapXStyle: vi.fn() }));
vi.mock("@/lib/haptics", () => ({ haptics: { success: vi.fn() } }));
vi.mock("@/lib/persistentStorage", () => ({
  requestPersistentStorage: mocks.requestPersistentStorage,
}));
vi.mock("@/lib/recentMapDataCache", () => ({
  isRecentMapDataCacheEnabled: () => false,
  setRecentMapDataCacheEnabled: mocks.setRecentMapDataCacheEnabled,
}));
vi.mock("@/lib/useNetworkStatus", () => ({
  useNetworkStatus: () => ({ online: true, metered: false }),
}));
vi.mock("@/lib/offlineAreas", async () => ({
  OfflinePackageApiError: (await import("@/lib/offlineAreas/packageApi")).OfflinePackageApiError,
  configureDefaultOfflinePackageResolver: vi.fn(),
  createOfflinePackageApi: () => mocks.api,
  createOfflinePackageStorage: () => mocks.storage,
  deleteOfflineGlyphCacheIfUnused: mocks.deleteGlyphs,
  downloadOfflinePackage: mocks.downloadOfflinePackage,
  getDefaultOfflinePackageResolver: () => ({ exclude: mocks.exclude }),
  notifyOfflinePackageChanged: mocks.notify,
  OFFLINE_PACKAGE_CHANGED_EVENT: "openmapx:offline-package-changed",
  validateOfflineStyleAssets: vi.fn(),
}));

vi.mock("@/lib/offlineSearch", () => ({
  prepareOfflineNames: mocks.prepareOfflineNames,
  deleteStoredNames: mocks.deleteStoredNames,
}));

vi.mock("./AreaPickerMap", () => ({
  AreaPickerMap: ({
    onChange,
    fitBbox,
  }: {
    fitBbox: unknown;
    onChange: (bbox: { west: number; south: number; east: number; north: number }) => void;
  }) => (
    <button
      type="button"
      data-bounds={JSON.stringify(fitBbox)}
      onClick={() => onChange({ west: 13, south: 52, east: 14, north: 53 })}
    >
      Choose fixture area
    </button>
  ),
}));
vi.mock("./OfflineAppStatus", () => ({ OfflineAppStatus: () => null }));
vi.mock("./OfflineMapView", () => ({ OfflineMapView: () => null }));

import { OfflinePackageApiError } from "@/lib/offlineAreas/packageApi";
import { OfflineSettingsClient } from "./OfflineSettingsClient";

function renderSettings() {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <OfflineSettingsClient />
    </NextIntlClientProvider>,
  );
}

async function startArea(user: ReturnType<typeof userEvent.setup>) {
  const open = await screen.findByRole("button", { name: "Download a new area" });
  await waitFor(() => expect(open).toBeEnabled());
  await user.click(open);
  await user.click(screen.getByRole("button", { name: "Choose fixture area" }));
  await user.click(screen.getByRole("button", { name: "Start download" }));
}

describe("OfflineSettingsClient download dialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.place.mockReset();
    mocks.regionSearch.mockReset().mockReturnValue({ data: [], isFetching: false });
    mocks.session.data = { user: { id: "user-a" } };
    mocks.session.isPending = false;
    mocks.storage.list.mockResolvedValue([]);
    mocks.api.capability.mockResolvedValue({
      available: true,
      provider: "openmapx",
      sourceMaxZoom: 14,
    });
    mocks.requestPersistentStorage.mockResolvedValue(true);
    mocks.api.prepare.mockImplementation(
      (...args: unknown[]) =>
        new Promise((_resolve, reject) => {
          const signal = args[1] as AbortSignal | undefined;
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        }),
    );
  });

  it("tells a failed search for a region from one without a match", async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    mocks.regionSearch.mockReturnValue({ isError: true, refetch });
    renderSettings();
    const open = await screen.findByRole("button", { name: "Download a new area" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    const field = screen.getByRole("combobox", { name: "Search for a place" });
    await user.click(field);
    expect(screen.getByText("Type at least 2 characters")).toBeInTheDocument();

    await user.type(field, "Leip");
    expect(screen.getByRole("alert")).toHaveTextContent("Suggestions couldn't be loaded.");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledOnce();

    mocks.regionSearch.mockReturnValue({ data: [], isFetching: false });
    await user.type(field, "x");
    expect(screen.getByText("No matching areas")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("frames the main group of islands in the offline area picker", async () => {
    mocks.place.mockReturnValue({
      boundingBox: [-68, 12, 7, 51],
      boundary: {
        type: "MultiPolygon",
        coordinates: [
          [
            [
              [6, 50],
              [7, 50],
              [7, 51],
              [6, 50],
            ],
          ],
          [
            [
              [-68, 12],
              [-67.9, 12],
              [-68, 12.1],
              [-68, 12],
            ],
          ],
        ],
      },
    });
    const user = userEvent.setup();
    renderSettings();
    await user.click(await screen.findByRole("button", { name: "Download a new area" }));
    expect(await screen.findByRole("button", { name: "Choose fixture area" })).toHaveAttribute(
      "data-bounds",
      JSON.stringify({ west: 6, south: 50, east: 7, north: 51 }),
    );
  });

  it("offers an update and retry without removing a native download", async () => {
    const unavailable = {
      packageId: "future",
      state: "unsupported",
      readyBytes: 123456,
      partialBytes: null,
    };
    mocks.storage.list.mockResolvedValue([
      { id: "future", name: "Berlin", status: "unsupported", bytesReceived: 123456, unavailable },
    ]);
    const user = userEvent.setup();
    renderSettings();
    expect(await screen.findByText(/update the app/i)).toBeInTheDocument();
    mocks.storage.list.mockResolvedValue([]);
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(en.settings.noAreas)).toBeInTheDocument();
    expect(mocks.storage.delete).not.toHaveBeenCalled();
  });

  it("offers only deletion for an unsupported area and allows retry", async () => {
    mocks.storage.list.mockResolvedValue([{ id: "future", name: "Berlin", status: "unsupported" }]);
    mocks.storage.delete.mockRejectedValueOnce(new Error("denied"));
    const user = userEvent.setup();
    renderSettings();
    expect(await screen.findByText(en.settings.offlineUnsupported)).toBeInTheDocument();
    await user.click(screen.getByText("Berlin"));
    expect(mocks.api.prepare).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: en.settings.remove }));
    await user.click(await screen.findByRole("button", { name: en.settings.remove }));
    expect(await screen.findByText(en.settings.offlineDeleteFailed)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: en.settings.remove }));
    expect(mocks.storage.delete).toHaveBeenLastCalledWith("future");
  });

  const berlin = {
    id: "berlin",
    name: "Berlin",
    status: "ready",
    manifest: {
      packageId: "berlin",
      archive: { byteLength: 1024 },
      coverage: { minZoom: 10, maxZoom: 14 },
    },
  };

  it("keeps removal and cancellation disabled until font cleanup finishes", async () => {
    const cleanup = Promise.withResolvers<void>();
    mocks.storage.list.mockResolvedValue([berlin]);
    mocks.deleteGlyphs.mockReturnValueOnce(cleanup.promise);
    const user = userEvent.setup();
    renderSettings();
    await user.click(await screen.findByRole("button", { name: en.settings.remove }));
    const dialog = await screen.findByRole("dialog", { name: en.settings.removeArea });
    const remove = within(dialog).getByRole("button", { name: en.settings.remove });
    mocks.storage.list.mockResolvedValue([]);
    try {
      await user.click(remove);
      await waitFor(() => expect(mocks.deleteGlyphs).toHaveBeenCalledOnce());
      expect(remove).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: en.settings.cancel })).toBeDisabled();
      await user.keyboard("{Escape}");
      expect(dialog).toBeInTheDocument();
      expect(mocks.storage.delete).toHaveBeenCalledExactlyOnceWith(berlin.id);
    } finally {
      await act(async () => cleanup.resolve());
    }
    expect(await screen.findByText(en.settings.noAreas)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("checks storage when a timed-out removal already deleted the area", async () => {
    mocks.storage.list.mockResolvedValue([berlin]);
    mocks.storage.delete.mockRejectedValueOnce(new Error("bridge request failed: timeout"));
    const user = userEvent.setup();
    renderSettings();
    await user.click(await screen.findByRole("button", { name: en.settings.remove }));
    const other = { id: "other", name: "Hamburg", status: "unsupported" };
    mocks.storage.list.mockResolvedValue([other]);
    await user.click(await screen.findByRole("button", { name: en.settings.remove }));
    expect(await screen.findByText("Hamburg")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText("Berlin")).not.toBeInTheDocument();
    expect(screen.queryByText(en.settings.offlineDeleteFailed)).not.toBeInTheDocument();
    expect(mocks.exclude).toHaveBeenCalledExactlyOnceWith(berlin.id);
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(berlin.id);
    expect(mocks.storage.delete).toHaveBeenCalledOnce();
    expect(mocks.deleteGlyphs).not.toHaveBeenCalled();
  });

  it("reports leftover fonts without offering to delete an already removed map again", async () => {
    const id = berlin.id;
    mocks.storage.list.mockResolvedValue([berlin]);
    mocks.deleteGlyphs.mockRejectedValueOnce(new Error("Cache Storage unavailable"));
    const user = userEvent.setup();
    renderSettings();
    await user.click(await screen.findByRole("button", { name: en.settings.remove }));
    mocks.storage.list.mockResolvedValue([]);
    await user.click(await screen.findByRole("button", { name: en.settings.remove }));
    await waitFor(() => expect(mocks.deleteGlyphs).toHaveBeenCalledOnce());
    expect(mocks.storage.delete).toHaveBeenCalledExactlyOnceWith(id);
    expect(mocks.exclude).toHaveBeenCalledExactlyOnceWith(id);
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith(id);
    expect(await screen.findByText(en.settings.noAreas)).toBeInTheDocument();
    expect(await screen.findByText(en.settings.offlineFontCleanupFailed)).toBeInTheDocument();
    expect(screen.queryByText(en.settings.offlineDeleteFailed)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.settings.overview })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: en.settings.close }));
    expect(screen.queryByText(en.settings.offlineFontCleanupFailed)).not.toBeInTheDocument();
  });

  it("refuses removal during another tab's download and allows retry once it finishes", async ({
    onTestFinished,
  }) => {
    vi.stubGlobal("navigator", { ...navigator, locks });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const id = `omp2-${"a".repeat(64)}`;
    mocks.storage.list.mockResolvedValue([
      {
        id,
        name: "Berlin",
        status: "downloading",
        manifest: {
          packageId: id,
          archive: { byteLength: 1024 },
          coverage: { minZoom: 10, maxZoom: 14 },
        },
        bytesReceived: 256,
        bytesTotal: 1024,
      },
    ]);
    const user = userEvent.setup();
    renderSettings();
    await user.click(await screen.findByRole("button", { name: en.settings.remove }));
    await locks.request(`openmapx-offline-package:${id}`, async () => {
      await user.click(await screen.findByRole("button", { name: en.settings.remove }));
      expect(mocks.storage.delete).not.toHaveBeenCalled();
      expect(mocks.exclude).not.toHaveBeenCalled();
      expect(mocks.notify).not.toHaveBeenCalled();
      expect(await screen.findByText(en.settings.offlineDeleteFailed)).toBeInTheDocument();
    });

    mocks.storage.list.mockResolvedValue([]);
    await user.click(screen.getByRole("button", { name: en.settings.remove }));
    expect(await screen.findByText(en.settings.noAreas)).toBeInTheDocument();
    expect(mocks.storage.delete).toHaveBeenCalledWith(id);
    expect(mocks.deleteStoredNames).toHaveBeenCalledExactlyOnceWith(id);
  });

  it("keeps local areas available but never opens remote preparation while signed out", async () => {
    mocks.session.data = null;
    renderSettings();

    expect(await screen.findByText("No offline areas yet.")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Download a new area" })).toBeNull();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/auth/oidc/sign-in",
    );
    expect(mocks.api.prepare).not.toHaveBeenCalled();
    expect(mocks.api.getJob).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "only opts in to recent map data when selected during download (%s)",
    async (optIn) => {
      const user = userEvent.setup();
      renderSettings();
      await user.click(await screen.findByRole("button", { name: "Download a new area" }));
      const dialog = within(await screen.findByRole("dialog"));
      const toggle = dialog.getByRole("switch", { name: en.settings.rememberRecentMapData });
      expect(toggle).not.toBeChecked();
      expect(dialog.getByText(en.settings.rememberRecentMapDataDescription)).toBeVisible();
      if (optIn) await user.click(toggle);
      await user.click(dialog.getByRole("button", { name: "Choose fixture area" }));
      await user.click(dialog.getByRole("button", { name: "Start download" }));
      await waitFor(() => expect(mocks.api.prepare).toHaveBeenCalledOnce());
      if (optIn) expect(mocks.setRecentMapDataCacheEnabled).toHaveBeenCalledWith(true);
      else expect(mocks.setRecentMapDataCacheEnabled).not.toHaveBeenCalled();
    },
  );

  it.each([null, { user: { id: "user-b" } }])(
    "closes and aborts preparation when the account changes to %j",
    async (session) => {
      const user = userEvent.setup();
      const view = renderSettings();
      await startArea(user);
      await waitFor(() => expect(mocks.api.prepare).toHaveBeenCalledTimes(1));
      const signal = mocks.api.prepare.mock.calls[0]?.[1] as AbortSignal;

      mocks.session.data = session;
      view.rerender(
        <NextIntlClientProvider locale="en" messages={en}>
          <OfflineSettingsClient />
        </NextIntlClientProvider>,
      );

      await waitFor(() => expect(signal.aborted).toBe(true));
      expect(screen.queryByText("Preparing the offline package…")).toBeNull();
      if (!session) expect(screen.getByRole("link", { name: "Sign in" })).not.toBeNull();
    },
  );

  it("replaces mutable selection controls with the submitted download summary", async () => {
    const user = userEvent.setup();
    renderSettings();

    const open = await screen.findByRole("button", { name: "Download a new area" });
    await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false));
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Choose fixture area" }));

    expect(screen.getAllByRole("slider")).toHaveLength(2);
    expect(screen.getByLabelText("Search for a place")).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "Start download" }));
    await waitFor(() => expect(mocks.api.prepare).toHaveBeenCalledTimes(1));

    expect(screen.queryAllByRole("slider")).toHaveLength(0);
    expect(screen.queryByLabelText("Search for a place")).toBeNull();
    expect(screen.getByText("Preparing the offline package…")).not.toBeNull();
    expect(screen.getByText(/z10–14/)).not.toBeNull();
    expect(screen.getByRole("button", { name: "Pause" })).not.toBeNull();
  });

  it("keeps the original submission if paused before the server replies", async () => {
    const user = userEvent.setup();
    const response = Promise.withResolvers<unknown>();
    mocks.api.prepare.mockImplementationOnce((_request, signal: AbortSignal) => {
      signal.addEventListener("abort", () => response.reject(signal.reason), { once: true });
      return response.promise;
    });
    const manifest = { packageId: "fixture" };
    mocks.downloadOfflinePackage.mockResolvedValue({ id: "fixture", manifest, status: "ready" });
    renderSettings();

    await startArea(user);
    await waitFor(() => expect(mocks.api.prepare).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "Pause" }));
    const resume = await screen.findByRole("button", { name: "Resume" });
    expect(mocks.api.prepare.mock.calls[0]?.[1].aborted).toBe(false);
    await user.click(resume);
    response.resolve({ status: "ready-to-download", manifest });

    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledOnce());
    expect(mocks.api.prepare).toHaveBeenCalledOnce();
  });

  it("replaces an archive that expired while the initial submission was paused", async () => {
    const user = userEvent.setup();
    const response = Promise.withResolvers<unknown>();
    const manifest = { packageId: "replacement" };
    mocks.api.prepare
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce({ status: "ready-to-download", manifest });
    mocks.downloadOfflinePackage
      .mockRejectedValueOnce(new OfflinePackageApiError("HTTP_404", 404, "gone"))
      .mockResolvedValueOnce({ id: "replacement", manifest, status: "ready" });
    renderSettings();

    await startArea(user);
    await waitFor(() => expect(mocks.api.prepare).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "Pause" }));
    const resume = await screen.findByRole("button", { name: "Resume" });
    response.resolve({ status: "ready-to-download", manifest: { packageId: "expired" } });
    await user.click(resume);

    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledTimes(2));
    expect(mocks.api.prepare).toHaveBeenCalledTimes(2);
    expect(mocks.downloadOfflinePackage.mock.calls[1]?.[2]).toEqual(manifest);
  });

  it("shows a submission failure received while paused before spending quota again", async () => {
    const user = userEvent.setup();
    const response = Promise.withResolvers<unknown>();
    const manifest = { packageId: "fixture" };
    mocks.api.prepare
      .mockReturnValueOnce(response.promise)
      .mockResolvedValue({ status: "ready-to-download", manifest });
    mocks.downloadOfflinePackage.mockResolvedValue({ id: "fixture", manifest, status: "ready" });
    renderSettings();

    await startArea(user);
    await waitFor(() => expect(mocks.api.prepare).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "Pause" }));
    const resume = await screen.findByRole("button", { name: "Resume" });
    response.reject(new OfflinePackageApiError("CAPACITY", 503, "full"));
    await user.click(resume);
    expect(await screen.findByText(en.settings.offlineFailedServerFull)).toBeVisible();
    expect(mocks.api.prepare).toHaveBeenCalledOnce();

    await user.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledOnce());
    expect(mocks.api.prepare).toHaveBeenCalledTimes(2);
  });

  it("ignores a previous account's download finishing after the new account opens the dialog", async () => {
    const user = userEvent.setup();
    const download = Promise.withResolvers<unknown>();
    const manifest = { packageId: "fixture" };
    mocks.api.prepare.mockResolvedValue({ status: "ready-to-download", manifest });
    mocks.downloadOfflinePackage.mockReturnValueOnce(download.promise);
    const view = renderSettings();
    await startArea(user);
    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledOnce());

    mocks.session.data = { user: { id: "user-b" } };
    view.rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <OfflineSettingsClient />
      </NextIntlClientProvider>,
    );
    await user.click(await screen.findByRole("button", { name: "Download a new area" }));
    await act(async () => download.resolve({ id: "fixture", manifest, status: "ready" }));
    expect(mocks.prepareOfflineNames).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Start download" })).toBeVisible();
  });

  it.each([503, 404])("resumes preparation after a job lookup returned HTTP %i", async (status) => {
    const user = userEvent.setup();
    const manifest = { packageId: "fixture" };
    const pending = { status: "preparing", jobId: "job", packageId: manifest.packageId };
    const ready = { ...pending, status: "ready-to-download", manifest };
    mocks.api.prepare.mockResolvedValueOnce(pending).mockResolvedValue(ready);
    mocks.api.getJob
      .mockRejectedValueOnce(new OfflinePackageApiError(`HTTP_${status}`, status, "unavailable"))
      .mockResolvedValue(ready);
    mocks.downloadOfflinePackage.mockResolvedValue({ id: "fixture", manifest, status: "ready" });
    renderSettings();

    await startArea(user);
    await user.click(await screen.findByRole("button", { name: "Resume" }));

    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledOnce());
    expect(mocks.api.prepare).toHaveBeenCalledTimes(status === 404 ? 2 : 1);
    expect(mocks.api.getJob).toHaveBeenCalledTimes(status === 404 ? 1 : 2);
    expect(mocks.storage.get).not.toHaveBeenCalled();
  });

  it("keeps a prepared area when paused before the first archive progress update", async () => {
    const user = userEvent.setup();
    const manifest = { packageId: "fixture" };
    mocks.api.prepare.mockResolvedValue({ status: "ready-to-download", manifest });
    mocks.downloadOfflinePackage
      .mockImplementationOnce(
        (_api, _storage, _manifest, { signal }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      )
      .mockResolvedValueOnce({ id: "fixture", manifest, status: "ready" });
    renderSettings();

    await startArea(user);
    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "Pause" }));
    await user.click(await screen.findByRole("button", { name: "Resume" }));

    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledTimes(2));
    expect(mocks.api.prepare).toHaveBeenCalledOnce();
    expect(mocks.downloadOfflinePackage.mock.calls[1]?.[2]).toBe(manifest);
  });

  it("resumes a paused transfer in the same modal and refreshes after closing", async () => {
    const user = userEvent.setup();
    const manifest = {
      packageId: "fixture",
      archive: { byteLength: 1024 },
      coverage: {
        bbox: { west: 13, south: 52, east: 14, north: 53 },
        minZoom: 10,
        maxZoom: 14,
      },
    };
    mocks.api.prepare.mockResolvedValue({
      jobId: "job",
      packageId: "fixture",
      status: "ready-to-download",
      manifest,
    });
    const pausedRecord = {
      id: "fixture",
      name: "Offline map",
      manifest,
      status: "paused",
      bytesReceived: 256,
      bytesTotal: 1024,
      verifiedPrefixBytes: 256,
      createdAt: 1,
      updatedAt: 1,
    };
    let attempts = 0;
    mocks.downloadOfflinePackage.mockImplementation((...args: unknown[]) => {
      attempts += 1;
      const options = args[3] as {
        signal: AbortSignal;
        onProgress?: (progress: {
          packageId: string;
          status: "downloading";
          bytesReceived: number;
          bytesTotal: number;
          speedBytesPerSecond: number;
        }) => void;
      };
      if (attempts === 2) {
        options.onProgress?.({
          packageId: "fixture",
          status: "downloading",
          bytesReceived: 512,
          bytesTotal: 1024,
          speedBytesPerSecond: 256,
        });
      }
      return new Promise((resolve) => {
        options.signal.addEventListener(
          "abort",
          () => resolve({ ...pausedRecord, bytesReceived: attempts === 1 ? 256 : 512 }),
          { once: true },
        );
      });
    });
    renderSettings();

    const open = await screen.findByRole("button", { name: "Download a new area" });
    await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false));
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Choose fixture area" }));
    await user.click(screen.getByRole("button", { name: "Start download" }));
    await screen.findByRole("button", { name: "Pause" });

    await user.click(screen.getByRole("button", { name: "Pause" }));
    await screen.findByRole("button", { name: "Close" });
    expect(screen.getByText("Paused")).not.toBeNull();
    expect(screen.queryByText("Error")).toBeNull();
    expect(screen.getByRole("button", { name: "Resume" })).not.toBeNull();
    expect(mocks.storage.list).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Resume" }));
    expect(await screen.findByText("50%")).not.toBeNull();

    await user.click(screen.getByRole("button", { name: "Pause" }));
    await user.click(await screen.findByRole("button", { name: "Close" }));

    await waitFor(() => expect(mocks.storage.list).toHaveBeenCalledTimes(2));
  });

  it("gets a finished download ready for search without a connection", async () => {
    const user = userEvent.setup();
    const manifest = { packageId: "fixture" };
    mocks.api.prepare.mockResolvedValue({ status: "ready-to-download", manifest });
    mocks.downloadOfflinePackage.mockResolvedValue({ id: "fixture", manifest, status: "ready" });
    renderSettings();

    const open = await screen.findByRole("button", { name: "Download a new area" });
    await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false));
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Choose fixture area" }));
    expect(mocks.prepareOfflineNames).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Start download" }));

    await waitFor(() => expect(mocks.prepareOfflineNames).toHaveBeenCalledOnce());
  });

  describe("with a server whose map covers one region", () => {
    const openPicker = async (coverage: object) => {
      mocks.api.capability.mockResolvedValue({
        available: true,
        provider: "openmapx",
        sourceMaxZoom: 14,
        sourceBounds: coverage,
      });
      const user = userEvent.setup();
      renderSettings();
      const open = await screen.findByRole("button", { name: "Download a new area" });
      await waitFor(() => expect(open).toBeEnabled());
      await user.click(open);
      await user.click(screen.getByRole("button", { name: "Choose fixture area" }));
      return user;
    };

    it("asks for the covered part of the area on the screen and says so", async () => {
      const user = await openPicker({ west: 13.1, south: 52.3, east: 13.8, north: 52.7 });
      expect(screen.getByText(en.settings.offlineAreaPartial)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Start download" }));
      await waitFor(() => expect(mocks.api.prepare).toHaveBeenCalledOnce());
      expect(mocks.api.prepare.mock.calls[0]?.[0]).toMatchObject({
        bbox: { west: 13.1, south: 52.3, east: 13.8, north: 52.7 },
      });
    });

    it("does not offer an area outside it", async () => {
      await openPicker({ west: 5, south: 50, east: 7, north: 51 });
      expect(screen.getByText(en.settings.offlineAreaNotCovered)).toBeVisible();
      expect(screen.getByRole("button", { name: "Start download" })).toBeDisabled();
    });
  });

  it("says what to do about a refused preparation instead of the server's words", async () => {
    mocks.api.prepare.mockResolvedValue({ status: "preparing", jobId: "job" });
    mocks.api.getJob.mockResolvedValue({
      jobId: "job",
      status: "failed",
      errorCode: "CAPACITY",
      errorMessage: "offline package capacity: configured package budget is full",
    });
    const user = userEvent.setup();
    renderSettings();
    const open = await screen.findByRole("button", { name: "Download a new area" });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Choose fixture area" }));
    await user.click(screen.getByRole("button", { name: "Start download" }));
    expect(await screen.findByText(en.settings.offlineFailedServerFull)).toBeVisible();
    expect(screen.queryByText(/configured package budget/)).toBeNull();
  });

  it("keeps the immutable transfer view and reports a failed preparation", async () => {
    const user = userEvent.setup();
    mocks.api.prepare.mockRejectedValue(new Error("Preparation exploded"));
    renderSettings();

    const open = await screen.findByRole("button", { name: "Download a new area" });
    await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(false));
    await user.click(open);
    await user.click(screen.getByRole("button", { name: "Choose fixture area" }));
    await user.click(screen.getByRole("button", { name: "Start download" }));

    await screen.findByRole("button", { name: "Close" });
    expect(screen.getByText(en.settings.offlineFailed)).toBeVisible();
    expect(screen.getByText("Error")).not.toBeNull();
    expect(screen.queryAllByRole("slider")).toHaveLength(0);
  });

  it("resumes verification with the transfer signal for both styles and their assets", async () => {
    const user = userEvent.setup();
    const manifest = {
      packageId: "fixture",
      archive: { byteLength: 1024 },
      coverage: { minZoom: 10, maxZoom: 14 },
    };
    mocks.storage.list.mockResolvedValue([
      {
        id: "fixture",
        name: "Fixture",
        manifest,
        status: "paused",
        bytesReceived: 1024,
        bytesTotal: 1024,
        verifiedPrefixBytes: 1024,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    mocks.downloadOfflinePackage.mockReturnValueOnce(new Promise(() => {}));
    renderSettings();
    await user.click(await screen.findByText("Fixture"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("Map verification paused")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Resume" }));
    expect(await dialog.findByText("Verifying the downloaded map…")).toBeVisible();
    expect(dialog.queryByText("100%")).toBeNull();

    const { loadOpenMapXStyle } = await import("@/lib/map");
    const { validateOfflineStyleAssets } = await import("@/lib/offlineAreas");
    const { signal, validateStyles } = mocks.downloadOfflinePackage.mock.calls[0]?.[3];
    expect(signal).toBeInstanceOf(AbortSignal);
    await validateStyles();
    for (const mode of ["light", "dark"]) {
      expect(loadOpenMapXStyle).toHaveBeenCalledWith(expect.anything(), mode, undefined, signal);
    }
    expect(validateOfflineStyleAssets).toHaveBeenCalledWith(manifest, expect.anything(), {
      apiBaseUrl: "https://api.example",
      signal,
    });
    await user.click(screen.getByRole("button", { name: "Pause" }));
    expect(signal.aborted).toBe(true);
  });

  it("opens an unfinished package in the transfer modal and resumes it there", async () => {
    const user = userEvent.setup();
    mocks.storage.list.mockResolvedValue([
      {
        id: "fixture",
        name: "Fixture",
        manifest: {
          packageId: "fixture",
          archive: { byteLength: 1024 },
          coverage: { minZoom: 10, maxZoom: 14 },
        },
        status: "paused",
        bytesReceived: 256,
        bytesTotal: 1024,
        verifiedPrefixBytes: 256,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    mocks.downloadOfflinePackage.mockImplementation((...args: unknown[]) => {
      const options = args[3] as {
        onProgress?: (progress: {
          packageId: string;
          status: "downloading";
          bytesReceived: number;
          bytesTotal: number;
          speedBytesPerSecond: number;
        }) => void;
      };
      options.onProgress?.({
        packageId: "fixture",
        status: "downloading",
        bytesReceived: 512,
        bytesTotal: 1024,
        speedBytesPerSecond: 256,
      });
      return new Promise(() => {});
    });
    renderSettings();

    await screen.findByText("Fixture");
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();

    await user.click(screen.getByText("Fixture"));
    expect(await screen.findByRole("progressbar", { name: "Paused" })).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Resume" }));

    expect(await screen.findByText("50%")).not.toBeNull();
    expect(screen.getByText("512 B / 1.0 KB")).not.toBeNull();
    expect(screen.getByText("256 B/s")).not.toBeNull();
  });

  it("prepares the area again when the server no longer has the paused download", async () => {
    const user = userEvent.setup();
    const bbox = { west: 13, south: 52, east: 14, north: 53 };
    const manifest = {
      packageId: "fixture",
      archive: { byteLength: 1024 },
      coverage: { bbox, minZoom: 10, maxZoom: 14 },
    };
    const paused = { id: "fixture", name: "Fixture", manifest, status: "paused" };
    mocks.storage.list.mockResolvedValue([
      { ...paused, bytesReceived: 256, bytesTotal: 1024, verifiedPrefixBytes: 256 },
    ]);
    const prepared = { ...manifest, packageId: "again" };
    // The device can already hold the new package from an earlier download.
    mocks.storage.get.mockImplementation(async (id) =>
      id === "again"
        ? { id, name: "Fixture", manifest: prepared, status: "ready" }
        : { ...paused, bytesReceived: 256 },
    );
    mocks.api.prepare
      .mockResolvedValueOnce({ status: "preparing", jobId: "job" })
      .mockResolvedValue({ status: "ready-to-download", manifest: prepared });
    mocks.api.getJob.mockResolvedValue({ status: "preparing", jobId: "job", packageId: "again" });
    mocks.downloadOfflinePackage
      .mockRejectedValueOnce(new OfflinePackageApiError("HTTP_404", 404, "gone"))
      .mockResolvedValueOnce({ id: "again", status: "ready" });
    renderSettings();

    await user.click(await screen.findByText("Fixture"));
    await user.click(await screen.findByRole("button", { name: "Resume" }));
    // A pause while the server prepares the new package must not forget the old one.
    await screen.findByText("Preparing the offline package…");
    await waitFor(() => expect(mocks.api.getJob).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "Pause" }));
    const resume = await screen.findByRole("button", { name: "Resume" });
    mocks.api.getJob.mockClear().mockResolvedValue({
      status: "ready-to-download",
      jobId: "job",
      packageId: "again",
      manifest: prepared,
    });
    await user.click(resume);

    await waitFor(() => expect(mocks.downloadOfflinePackage).toHaveBeenCalledTimes(2));
    expect(mocks.api.prepare).toHaveBeenCalledOnce();
    expect(mocks.api.getJob).toHaveBeenCalledWith("job", expect.any(AbortSignal));
    expect(mocks.api.prepare.mock.calls[0]?.[0]).toMatchObject({ bbox, minZoom: 10, maxZoom: 14 });
    expect(mocks.downloadOfflinePackage.mock.calls[1]?.[2]).toBe(prepared);
    expect(mocks.storage.delete.mock.calls).toEqual([["fixture"]]);
    expect(mocks.storage.delete.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.downloadOfflinePackage.mock.invocationCallOrder[1] ?? 0,
    );
  });
});
