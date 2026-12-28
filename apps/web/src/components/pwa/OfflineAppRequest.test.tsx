import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { OfflineAppStatus } from "@/app/settings/offline/OfflineAppStatus";
import { notifyOfflinePackageChanged } from "@/lib/offlineAreas/packageDownload";
import { act, render, screen, userEvent, waitFor } from "@/test";
import en from "../../../../../packages/i18n/locales/en.json";
import { OfflineAppRequest } from "./OfflineAppRequest";

const areas = vi.hoisted(() => ({ list: vi.fn() }));
const shell = vi.hoisted(() => ({ installed: false }));
vi.mock("@/lib/offlineAreas/packageStorage", () => ({ createOfflinePackageStorage: () => areas }));
vi.mock("@/lib/mobile/mobileShellEnvironment", async (original) => ({
  ...(await original<typeof import("@/lib/mobile/mobileShellEnvironment")>()),
  isInstalledShell: () => shell.installed,
}));

/** What the service worker is asked for, with the port it answers on. */
const postMessage = vi.fn((_message: { keep: boolean }, _transfer: MessagePort[]) => {});
const requests = () => postMessage.mock.calls.map(([message]) => message);
const answer = (kept: boolean) => postMessage.mock.lastCall?.[1][0]?.postMessage({ kept });

function open() {
  return act(async () =>
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <OfflineAppRequest />
        <OfflineAppStatus />
      </NextIntlClientProvider>,
    ),
  );
}

beforeEach(() => {
  shell.installed = false;
  areas.list.mockReset().mockResolvedValue([{ id: "berlin", status: "ready" }]);
  postMessage.mockClear();
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve({ active: { postMessage } }) },
  });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, "serviceWorker");
});

it("asks for a copy of the app while there are downloaded areas and says when it is saved", async () => {
  await open();
  expect(requests()).toEqual([{ type: "KEEP_OFFLINE_APP", keep: true, language: "en" }]);
  expect(screen.getByRole("status")).toHaveTextContent(en.settings.offlineAppSaving);
  answer(true);
  await screen.findByText(en.settings.offlineAppSaved);

  areas.list.mockResolvedValue([]);
  await act(async () => notifyOfflinePackageChanged("berlin"));
  expect(postMessage.mock.lastCall?.[0]).toMatchObject({ keep: false });
  expect(screen.queryByRole("status")).toBeNull();
});

it("says when the copy could not be saved and tries again on request", async () => {
  await open();
  answer(false);
  expect(await screen.findByRole("alert")).toHaveTextContent(en.settings.offlineAppFailed);

  await userEvent.click(screen.getByRole("button", { name: en.settings.offlineAppRetry }));
  await waitFor(() => expect(postMessage).toHaveBeenCalledTimes(2));
  answer(true);
  await screen.findByText(en.settings.offlineAppSaved);
});

it("says so when the worker never answers", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  Object.assign(navigator.serviceWorker, { ready: new Promise(() => {}) });
  await open();
  expect(screen.getByRole("status")).toHaveTextContent(en.settings.offlineAppSaving);
  await act(() => vi.advanceTimersByTimeAsync(5 * 60 * 1000));
  expect(screen.getByRole("alert")).toHaveTextContent(en.settings.offlineAppFailed);
});

it("counts only areas that can be opened, as they were read last", async () => {
  let finishFirst = (_areas: unknown) => {};
  areas.list.mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)));
  areas.list.mockResolvedValue([{ id: "berlin", status: "paused" }]);
  await open();
  await act(async () => notifyOfflinePackageChanged("berlin"));
  await act(async () => finishFirst([{ id: "berlin", status: "ready" }]));
  expect(requests()).toEqual([expect.objectContaining({ keep: false })]);
});

it("leaves the copy alone when the areas cannot be read", async () => {
  areas.list.mockRejectedValue(new Error("storage"));
  await open();
  expect(postMessage).not.toHaveBeenCalled();
});

it("gives the copy up only when the only area is gone, not while its archive cannot be read", async () => {
  await open();
  answer(true);
  await screen.findByText(en.settings.offlineAppSaved);

  const failed = (code: string) => [{ id: "berlin", status: "error", lastError: { code } }];
  areas.list.mockResolvedValue(failed("STORAGE_UNAVAILABLE"));
  await act(async () => notifyOfflinePackageChanged("berlin"));
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status")).toHaveTextContent(en.settings.offlineAppSaved);

  areas.list.mockResolvedValue(failed("ARCHIVE_MISSING"));
  await act(async () => notifyOfflinePackageChanged("berlin"));
  expect(postMessage.mock.lastCall?.[0]).toMatchObject({ keep: false });
});

it("says in the phone app what the copy adds to its built-in map", async () => {
  shell.installed = true;
  await open();
  expect(screen.getByRole("status")).toHaveTextContent(en.settings.offlineAppSavingInPhoneApp);
  answer(true);
  await screen.findByText(en.settings.offlineAppSavedInPhoneApp);
});

it("does nothing where no service worker can keep a copy, as in the iPhone app", async () => {
  Reflect.deleteProperty(navigator, "serviceWorker");
  await open();
  expect(areas.list).not.toHaveBeenCalled();
});
