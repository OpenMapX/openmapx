import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const { authority, getPrivacyDataRequests, requestPrivacyExport, translate } = vi.hoisted(() => ({
  authority: { authorityKey: null as string | null },
  getPrivacyDataRequests: vi.fn(),
  requestPrivacyExport: vi.fn(),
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
}));

vi.mock("@/providers/SessionAuthorityBoundary", () => ({
  useSettledSessionAuthority: () => ({ ...authority }),
}));

import { PENDING_EXPORT_KEY, PrivacyDataSection } from "./PrivacyDataSection";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  sessionStorage.clear();
  authority.authorityKey = null;
});

it("shows no requests of another account that was signed in before", async () => {
  const request = { id: "a", kind: "portability", status: "in_progress", version: 1 };
  getPrivacyDataRequests.mockResolvedValueOnce({ requests: [request] });
  const view = render(<PrivacyDataSection />);
  expect(await screen.findByText("privacyData.portability")).toBeVisible();

  getPrivacyDataRequests.mockResolvedValueOnce({ requests: [] });
  authority.authorityKey = "b";
  view.rerender(<PrivacyDataSection />);
  expect(screen.queryByText("privacyData.portability")).not.toBeInTheDocument();
  expect(await screen.findByText("privacyData.noRequests")).toBeVisible();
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
  const { unmount } = render(<PrivacyDataSection />);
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
  const { unmount } = render(<PrivacyDataSection />);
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
  render(<PrivacyDataSection />);
  expect(await screen.findByRole("alert")).toHaveTextContent("privacyData.loadFailed");
});

it("finishes loading an empty list while mounted", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  render(<PrivacyDataSection />);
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
  render(<PrivacyDataSection />);
  await screen.findByText("privacyData.noRequests");
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith("/auth/privacy"));
  expect(JSON.parse(sessionStorage.getItem(PENDING_EXPORT_KEY) ?? "null")).toMatchObject({
    retried: false,
  });
});

it("continues the export once after returning from the fresh sign-in", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(PENDING_EXPORT_KEY, JSON.stringify({ at: Date.now(), retried: false }));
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
  render(<PrivacyDataSection />);
  await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
  expect(requestPrivacyExport).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull();
});

it("ignores an expired export intent", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(
    PENDING_EXPORT_KEY,
    JSON.stringify({ at: Date.now() - 11 * 60_000, retried: false }),
  );
  render(<PrivacyDataSection />);
  await screen.findByText("privacyData.noRequests");
  expect(requestPrivacyExport).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull();
});

it("retries once and then explains the second-factor requirement instead of redirecting again", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(PENDING_EXPORT_KEY, JSON.stringify({ at: Date.now(), retried: false }));
  requestPrivacyExport.mockResolvedValue(
    Response.json({ code: "FRESH_SIGN_IN_REQUIRED" }, { status: 401 }),
  );
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  render(<PrivacyDataSection />);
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
  render(<PrivacyDataSection />);
  await screen.findByText("privacyData.noRequests");
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("privacyData.exportInProgress");
});

it("directs the person to the operator when an export has a conflicting account link", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  requestPrivacyExport.mockResolvedValue(
    Response.json(
      { code: "SUBJECT_LOCATOR_CONFLICT", error: "private account details" },
      { status: 409 },
    ),
  );
  render(<PrivacyDataSection />);
  await screen.findByText("privacyData.noRequests");
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("privacyData.exportContactOperator");
  expect(alert).not.toHaveTextContent("private account details");
});

it("asks the person to try again later when the server cannot start a download", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  requestPrivacyExport.mockResolvedValue(
    Response.json({ code: "PRIVACY_SERVICE_UNAVAILABLE" }, { status: 503 }),
  );
  render(<PrivacyDataSection />);
  await screen.findByText("privacyData.noRequests");
  fireEvent.click(screen.getByRole("button", { name: "privacyData.downloadExport" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("privacyData.exportUnavailable");
});

it("does not retry an intent that was already retried", async () => {
  getPrivacyDataRequests.mockResolvedValue({ requests: [] });
  sessionStorage.setItem(PENDING_EXPORT_KEY, JSON.stringify({ at: Date.now(), retried: true }));
  render(<PrivacyDataSection />);
  await screen.findByText("privacyData.noRequests");
  expect(requestPrivacyExport).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(PENDING_EXPORT_KEY)).toBeNull();
});
