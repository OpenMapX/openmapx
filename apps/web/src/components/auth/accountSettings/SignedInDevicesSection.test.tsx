import type { AccountSession } from "@openmapx/core/account-sessions-sdk";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MutationErrorNotice } from "@/components/MutationErrorNotice";
import { createQueryWrapper, render, screen, userEvent, waitFor, within } from "@/test";
import de from "../../../../../../packages/i18n/locales/de.json";
import en from "../../../../../../packages/i18n/locales/en.json";
import { PasswordSection } from "./PasswordSection";
import { SignedInDevicesSection } from "./SignedInDevicesSection";

const refreshSession = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: { user: { id: "ada" }, session: { id: "laptop" } } }),
  refreshSession,
}));

const laptop: AccountSession = {
  id: "laptop",
  current: true,
  createdAt: "2026-12-20T10:00:00.000Z",
  expiresAt: "2026-12-27T10:00:00.000Z",
  openedByAdministrator: false,
  browser: "Firefox",
  system: "Windows",
};
const phone: AccountSession = {
  ...laptop,
  id: "phone",
  current: false,
  createdAt: "2026-12-22T10:00:00.000Z",
  browser: "Safari",
  system: "iOS",
};
const app: AccountSession = { ...phone, id: "app", browser: null, system: "Android" };
const unknown: AccountSession = { ...phone, id: "unknown", browser: null, system: null };
const support: AccountSession = { ...phone, id: "support", openedByAdministrator: true };

const text = en.account.signedInDevices;
const setMessage = vi.fn();
/** What the API holds; ending a session removes it, as the server does. */
let sessions: AccountSession[] = [];
let answer: ((method: string, path: string) => Response | Promise<Response> | undefined) | null;
const requests: string[] = [];
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

beforeEach(() => {
  setMessage.mockReset();
  refreshSession.mockReset();
  sessions = [phone, laptop];
  answer = null;
  requests.length = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, "https://x.test");
    const method = init?.method ?? "GET";
    requests.push(`${method} ${pathname}`);
    const special = await answer?.(method, pathname);
    if (special) return special;
    if (method === "GET") return json({ sessions });
    sessions = sessions.filter(
      ({ current, id }) => current || (method === "DELETE" && !pathname.endsWith(`/${id}`)),
    );
    return json({ ok: true });
  });
});
afterEach(() => vi.unstubAllGlobals());

function renderSection(locale: "en" | "de" = "en") {
  const Queries = createQueryWrapper();
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : de} timeZone="UTC">
      <Queries>
        <PasswordSection
          credentials={{ hasPassword: true, accountsFailed: false, reloadAccounts: vi.fn() }}
          email="ada@example.test"
          setMessage={setMessage}
        />
        <SignedInDevicesSection setMessage={setMessage} />
        <MutationErrorNotice />
      </Queries>
    </NextIntlClientProvider>,
  );
}
const rowOf = async (device: string) => {
  const row = (await screen.findByText(device)).closest("li");
  if (!row) throw new Error(`No row for ${device}`);
  return within(row);
};
const signOutButton = (device: string) =>
  screen.findByRole("button", { name: new RegExp(`^Sign out ${device}, signed in on .*2026`) });

describe("SignedInDevicesSection", () => {
  it("names each device and marks the one in use, which has no button", async () => {
    sessions = [phone, app, unknown, laptop];
    renderSection();
    const current = await rowOf("Firefox on Windows");
    expect(current.getByText(text.thisDevice)).toBeInTheDocument();
    expect(current.queryByRole("button")).toBeNull();
    expect(screen.getAllByText(text.thisDevice)).toHaveLength(1);
    for (const device of ["Safari on iOS", "Android", text.unknownDevice]) {
      const row = await rowOf(device);
      expect(row.getByText(/^Signed in on .*2026.*Ends on .*2026/)).toBeInTheDocument();
      expect(await signOutButton(device)).toBeInTheDocument();
    }
    expect(screen.queryByText(text.onlyThisDevice)).toBeNull();
  });

  it("says so when no other device is signed in", async () => {
    sessions = [laptop];
    renderSection();
    expect(await screen.findByText(text.onlyThisDevice)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Sign out/ })).toBeNull();
  });

  it("shows loading, then a failure with a retry, and never an empty state for either", async () => {
    let release = (_response: Response) => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });
    renderSection();
    expect(screen.getByRole("status", { name: en.common.loading })).toBeInTheDocument();
    release(json({ error: "Internal Server Error" }, 500));
    expect(await screen.findByText(text.loadFailed)).toBeInTheDocument();
    expect(screen.queryByText(text.onlyThisDevice)).toBeNull();
    answer = null;
    await userEvent.click(screen.getByRole("button", { name: en.common.retry }));
    expect(await screen.findByText("Safari on iOS")).toBeInTheDocument();
  });

  it("signs out one device after asking", async () => {
    sessions = [phone, app, laptop];
    renderSection();
    await userEvent.click(await signOutButton("Safari on iOS"));
    const dialog = await screen.findByRole("dialog", { name: "Sign out “Safari on iOS”?" });
    expect(within(dialog).getByRole("button", { name: en.common.cancel })).toHaveFocus();
    expect(requests).toEqual(["GET /api/me/sessions"]);

    await userEvent.click(within(dialog).getByRole("button", { name: en.account.signOut }));
    await waitFor(() => expect(screen.queryByText("Safari on iOS")).toBeNull());
    expect(requests).toContain("DELETE /api/me/sessions/phone");
    expect(screen.getByText("Android")).toBeInTheDocument();
    await waitFor(() =>
      expect(setMessage).toHaveBeenLastCalledWith({
        type: "success",
        text: "“Safari on iOS” was signed out.",
      }),
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: text.title })).toHaveFocus());
  });

  it("signs out all other devices after asking", async () => {
    sessions = [phone, app, laptop];
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: text.signOutOthers }));
    const dialog = await screen.findByRole("dialog", { name: text.signOutOthersTitle });
    await userEvent.click(within(dialog).getByRole("button", { name: en.account.signOut }));
    expect(await screen.findByText(text.onlyThisDevice)).toBeInTheDocument();
    expect(requests).toContain("POST /api/me/sessions/end-others");
    expect(screen.getByText("Firefox on Windows")).toBeInTheDocument();
    await waitFor(() =>
      expect(setMessage).toHaveBeenLastCalledWith({
        type: "success",
        text: text.othersSignedOut,
      }),
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: text.title })).toHaveFocus());
  });

  it("holds the question while the action runs and reports a failure like other sections", async () => {
    renderSection();
    await userEvent.click(await signOutButton("Safari on iOS"));
    let release = (_response: Response) => {};
    answer = (method) =>
      method === "DELETE"
        ? new Promise<Response>((resolve) => {
            release = resolve;
          })
        : undefined;
    const confirm = () => screen.getByRole("button", { name: en.account.signOut });
    await userEvent.click(confirm());
    await waitFor(() => expect(confirm()).toBeDisabled());
    release(json({ error: "Internal Server Error" }, 500));
    expect(await screen.findByText(en.common.actionFailed)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await signOutButton("Safari on iOS")).toHaveFocus();
    expect(setMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it("offers a new sign-in when this device was signed out in the meantime", async () => {
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: text.signOutOthers }));
    answer = () => json({ error: "Authentication required" }, 401);
    await userEvent.click(screen.getByRole("button", { name: en.account.signOut }));
    expect(await screen.findByText(en.common.signedOutRetry)).toBeInTheDocument();
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });

  it("no longer lists the devices that a password change signed out", async () => {
    renderSection();
    expect(await screen.findByText("Safari on iOS")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: en.account.changePassword }));
    await userEvent.type(screen.getByLabelText(en.account.currentPassword), "old-password-1234");
    await userEvent.type(screen.getByLabelText(en.account.newPassword), "new-password-1234");
    await userEvent.click(screen.getByRole("button", { name: en.account.updatePassword }));
    expect(await screen.findByText(text.onlyThisDevice)).toBeInTheDocument();
    expect(requests).toContain("POST /api/auth/change-password");
  });

  it("labels a sign-in an administrator opened, which the person can end", async () => {
    sessions = [support, laptop];
    renderSection();
    const row = await rowOf("Safari on iOS");
    expect(row.getByText(text.openedByAdministrator)).toBeInTheDocument();
    expect(row.getByRole("button")).toBeInTheDocument();
  });

  it("offers an impersonating administrator no sign-out", async () => {
    sessions = [
      { ...support, current: true },
      { ...laptop, current: false },
    ];
    renderSection();
    expect(await screen.findByText(text.impersonating)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Sign out/ })).toBeNull();
  });

  it("names devices in German", async () => {
    renderSection("de");
    expect(await screen.findByText("Safari unter iOS")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Abmelden: Safari unter iOS, angemeldet am .*2026/ }),
    ).toBeInTheDocument();
  });
});
