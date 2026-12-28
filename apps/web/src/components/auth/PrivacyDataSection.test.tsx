import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { getPrivacyDataRequests, requestPrivacyExport, session, translate } = vi.hoisted(() => ({
  getPrivacyDataRequests: vi.fn(),
  requestPrivacyExport: vi.fn(),
  session: { current: null as unknown },
  translate: (key: string) => key,
}));
vi.mock("next-intl", async () => ({
  ...(await import("@/test/intl")).mockNextIntl(),
  useTranslations: () => translate,
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  getPrivacyDataRequests,
  requestPrivacyExport,
  useSession: () => session.current,
}));

import { MAX_SAVED_FILE_BYTES } from "@openmapx/core/navigation";
import { CHANNEL_GLOBAL } from "@/lib/mobile/mobileShellEnvironment";
import { SessionAuthorityBoundary } from "@/providers/SessionAuthorityBoundary";
import { FileSaveNotice } from "../FileSaveNotice";
import { PENDING_EXPORT_KEY, PrivacyDataSection } from "./PrivacyDataSection";

const sessionOf = (userId: string | null, isPending = false) => ({
  data: userId && { user: { id: userId }, session: { id: `session-${userId}` } },
  isPending,
  error: null,
});
const page = () => (
  <SessionAuthorityBoundary>
    <FileSaveNotice />
    <PrivacyDataSection />
  </SessionAuthorityBoundary>
);
const renderSection = () => render(page());
const pendingExport = (changes: object = {}) =>
  JSON.stringify({ userId: "ada", at: Date.now(), retried: false, ...changes });

beforeEach(() => {
  session.current = sessionOf("ada");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  sessionStorage.clear();
});

it("does not fetch request details when the list arrives after unmount", async () => {
  let resolve!: (value: { requests: { id: string }[] }) => void;
  getPrivacyDataRequests.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const fetch = vi.fn().mockResolvedValue({ ok: false });
  vi.stubGlobal("fetch", fetch);
  const { unmount } = renderSection();
  unmount();
  await act(async () => {
    resolve({ requests: [{ id: "pending-request" }] });
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("settles a failed list request safely after browser teardown", async () => {
  let reject!: (reason: Error) => void;
  getPrivacyDataRequests.mockReturnValue(
    new Promise((_resolve, fail) => {
      reject = fail;
    }),
  );
  const { unmount } = renderSection();
  unmount();
  await act(async () => {
    vi.stubGlobal("window", undefined);
    try {
      reject(new Error("Request failed after teardown"));
      // Flush both catch and finally while the browser global is unavailable.
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("shows a list failure while the section is still mounted", async () => {
  getPrivacyDataRequests.mockRejectedValue(new Error("List unavailable"));
  renderSection();
  expect(await screen.findByRole("alert")).toHaveTextContent("privacyData.loadFailed");
});

it("finishes loading an empty list while mounted", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  renderSection();
  expect(await screen.findByText("privacyData.noRequests")).toBeVisible();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});

it("sends the person through a fresh sign-in and keeps only the export intent", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  requestPrivacyExport.mockResolvedValue(
    Response.json({ code: "FRESH_SIGN_IN_REQUIRED" }, { status: 401 }),
  );
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  renderSection();
  await screen.findByText("privacyData.noRequests");
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith("/auth/privacy"));
  expect(JSON.parse(sessionStorage.getItem(PENDING_EXPORT_KEY) ?? "null")).toMatchObject({
    userId: "ada",
    retried: false,
  });
});

it("continues the export once after returning from the fresh sign-in", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(PENDING_EXPORT_KEY, pendingExport());
  requestPrivacyExport.mockResolvedValue(
    new Response(new Blob(["zip"]), {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-disposition": 'attachment; filename="openmapx-data-export-1234abcd.zip"',
      },
    }),
  );
  const createObjectURL = vi.fn(() => "blob:export");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
  renderSection();
  await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
  expect(requestPrivacyExport).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull();
});

it("continues the export for the session that arrives after the page", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  requestPrivacyExport.mockReturnValue(new Promise(() => {}));
  sessionStorage.setItem(PENDING_EXPORT_KEY, pendingExport());
  session.current = sessionOf(null, true);
  const { rerender } = render(page(), { reactStrictMode: true });
  await screen.findByText("privacyData.noRequests");
  expect(requestPrivacyExport).not.toHaveBeenCalled();

  session.current = sessionOf("ada");
  rerender(page());
  await waitFor(() => expect(requestPrivacyExport).toHaveBeenCalledOnce());
  expect(requestPrivacyExport.mock.calls[0]?.[1].signal.aborted).toBe(false);
});

it("neither redirects nor continues for the next account when the session ends", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  let answer = (_: Response) => {};
  requestPrivacyExport.mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  const { rerender } = renderSection();
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  const signal = requestPrivacyExport.mock.calls[0]?.[1].signal;

  session.current = sessionOf(null);
  rerender(page());
  expect(signal.aborted).toBe(true);
  await act(async () => answer(Response.json({ code: "FRESH_SIGN_IN_REQUIRED" }, { status: 401 })));
  await screen.findByText("privacyData.noRequests");
  expect(assign).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull();
});

it("ignores an expired export intent", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(PENDING_EXPORT_KEY, pendingExport({ at: Date.now() - 11 * 60_000 }));
  renderSection();
  await screen.findByText("privacyData.noRequests");
  expect(requestPrivacyExport).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull();
});

it("retries once and then explains the second-factor requirement instead of redirecting again", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(PENDING_EXPORT_KEY, pendingExport());
  requestPrivacyExport.mockResolvedValue(
    Response.json({ code: "FRESH_SIGN_IN_REQUIRED" }, { status: 401 }),
  );
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  renderSection();
  expect(await screen.findByText("privacyData.secondFactorRequired")).toBeVisible();
  expect(requestPrivacyExport).toHaveBeenCalledTimes(1);
  expect(assign).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull();
});

it("explains that another download for the account is still running", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  requestPrivacyExport.mockResolvedValue(
    Response.json({ code: "EXPORT_IN_PROGRESS" }, { status: 409 }),
  );
  renderSection();
  await screen.findByText("privacyData.noRequests");
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("privacyData.exportInProgress");
});

it.each([
  ["SUBJECT_LOCATOR_CONFLICT", 409, "privacyData.exportContactOperator"],
  ["PRIVACY_CONFIGURATION_INCOMPLETE", 503, "privacyData.exportSetupIncomplete"],
])(
  "says what the operator has to do when an export is refused with %s",
  async (code, status, text) => {
    getPrivacyDataRequests.mockResolvedValue({ requests: [] });
    requestPrivacyExport.mockResolvedValue(
      Response.json({ code, error: "private account details" }, { status }),
    );
    renderSection();
    await screen.findByText("privacyData.noRequests");
    fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent("private account details");
  },
);

it("asks the person to try again later when the server cannot start a download", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  requestPrivacyExport.mockResolvedValue(
    Response.json({ code: "PRIVACY_SERVICE_UNAVAILABLE" }, { status: 503 }),
  );
  renderSection();
  await screen.findByText("privacyData.noRequests");
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("privacyData.exportUnavailable");
});

it("stops loading an export that is too large for the phone app to save", async () => {
  vi.stubGlobal(CHANNEL_GLOBAL, { nonce: "nonce-abc" });
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  const quarter = new Uint8Array(MAX_SAVED_FILE_BYTES / 4);
  let left = 6;
  const pull = (controller: ReadableStreamDefaultController) =>
    left-- > 0 ? controller.enqueue(quarter) : controller.close();
  const cancel = vi.fn();
  requestPrivacyExport.mockResolvedValue(new Response(new ReadableStream({ pull, cancel })));
  renderSection();
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  // Only the app's notice says why. Trying again, as this page suggests, would not help.
  expect(await screen.findByRole("alert")).toHaveTextContent("tooLarge");
});

it.each([
  ["was already retried", { retried: true }],
  ["is of another account", { userId: "bob" }],
  ["names no account", { userId: undefined }],
])("does not continue an intent that %s", async (_, changes) => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(PENDING_EXPORT_KEY, pendingExport(changes));
  renderSection();
  await waitFor(() => expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull());
  expect(requestPrivacyExport).not.toHaveBeenCalled();
});
