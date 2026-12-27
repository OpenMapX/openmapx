import type { OsmContributionCapabilities } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthNoticeStore } from "@/stores/authNoticeStore";
import { nth } from "@/test";

const sessionState: { data: unknown; isPending: boolean } = { data: null, isPending: false };

const capabilities = {
  data: undefined as OsmContributionCapabilities | undefined,
  isPending: false,
  isError: false,
  refetch: vi.fn(),
};
const readCapabilities = vi.fn((_enabled: boolean) => capabilities);
const api = vi.hoisted(() => ({
  linkSocial: vi.fn(),
  listAccounts: vi.fn(),
  addPasskey: vi.fn(),
  listUserPasskeys: vi.fn(),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => sessionState,
  useCapabilities: () => ({ signInProviders: ["openstreetmap"] }),
  useOsmContributionCapabilities: (enabled: boolean) => readCapabilities(enabled),
  authClient: {
    linkSocial: api.linkSocial,
    listAccounts: api.listAccounts,
    passkey: { addPasskey: api.addPasskey, listUserPasskeys: api.listUserPasskeys },
  },
}));
// The dialog's own flows have their own suite; here it matters only whether the
// page offers it and where it sends the user back to.
vi.mock("@/components/auth/AuthDialog", () => ({
  AuthDialog: (props: { callbackPath?: string; dismissible?: boolean }) => (
    <div
      data-testid="auth-dialog"
      data-callback-path={props.callbackPath}
      data-dismissible={String(props.dismissible)}
    />
  ),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "https://api.example.test" }),
}));
// The page is a server component; its async translator has no jsdom equivalent,
// so it reads the same catalogue the client half renders from.
vi.mock("next-intl/server", async () =>
  (await import("@/test/intl")).mockNextIntlServerWithCatalog(),
);

const { ACCOUNT_CHANGE_CODE } = await import("@/lib/mobile/systemAuth");
const { providerErrorUrl } = await import("@/lib/authReturn");
const { AuthNotice } = await import("@/components/auth/AuthNotice");
const { MobileAuthClient } = await import("./MobileAuthClient");
const MobileAuthPage = (await import("./page")).default;
const MobileAuthCallbackPage = (await import("./callback/page")).default;

const STATE = "s".repeat(22);
const CHALLENGE = "c".repeat(43);

const OSM_READY: OsmContributionCapabilities = {
  enabled: true,
  directEditingEnabled: true,
  linked: true,
  canWriteApi: true,
  canWriteNotes: true,
  contributorTermsAgreed: true,
  activeBlock: false,
  requiredScopes: [],
  actions: { reauthorize: false },
};

const replaced: string[] = [];
const assigned: string[] = [];

beforeEach(() => {
  sessionState.data = { user: { id: "user-A", name: "Ada", email: "ada@example.com" } };
  sessionState.isPending = false;
  capabilities.data = OSM_READY;
  capabilities.refetch.mockReset().mockImplementation(async () => ({ data: capabilities.data }));
  readCapabilities.mockClear();
  api.linkSocial
    .mockReset()
    .mockResolvedValue({ data: { url: "https://osm.test/oauth" }, error: null });
  api.listAccounts.mockReset().mockResolvedValue({ data: [], error: null });
  api.addPasskey
    .mockReset()
    .mockResolvedValue({ data: { id: "key-a", name: "My phone" }, error: null });
  api.listUserPasskeys.mockReset().mockResolvedValue({ data: [], error: null });
  replaced.length = 0;
  assigned.length = 0;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      replace: (url: string) => replaced.push(url),
      assign: (url: string) => assigned.push(url),
      href: "https://openmapx.test/mobile-auth",
      pathname: "/mobile-auth",
      search: "?purpose=link-provider",
      origin: "https://openmapx.test",
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderClient(props: Record<string, unknown> = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <MobileAuthClient purpose="sign-in" state={STATE} codeChallenge={CHALLENGE} {...props} />
    </NextIntlClientProvider>,
  );
}

function stubIssue(response: { ok: boolean; body?: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return {
      ok: response.ok,
      status: response.ok ? 200 : 400,
      json: async () => response.body ?? {},
    };
  });
  return calls;
}

describe("MobileAuthClient", () => {
  it("issues a handoff and returns through the verified callback on this origin", async () => {
    const calls = stubIssue({
      ok: true,
      body: { callbackCode: "code-value", token: "must-not-appear" },
    });
    const view = renderClient();
    expect(view.queryByTestId("auth-dialog")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: en.mobileAuth.continueToApp }));

    await waitFor(() => expect(replaced).toHaveLength(1));
    const callback = new URL(nth(replaced, 0));
    // An App Link or Universal Link on the page's own origin, which the OS
    // routes to the app the association files name.
    expect(callback.origin).toBe("https://openmapx.test");
    expect(callback.pathname).toBe("/mobile-auth/callback");
    expect(callback.searchParams.get("code")).toBe("code-value");
    expect(callback.searchParams.get("state")).toBe(STATE);
    expect(nth(calls, 0).url).toBe("https://api.example.test/api/mobile-auth/issue");
    expect(replaced[0]).not.toContain("must-not-appear");
    expect(replaced[0]).not.toContain(CHALLENGE);
  });

  it("sends the purpose, state and challenge and nothing else", async () => {
    const calls = stubIssue({ ok: true, body: { callbackCode: "code-value" } });
    const view = renderClient();

    fireEvent.click(view.getByRole("button", { name: en.mobileAuth.continueToApp }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.parse(String(nth(calls, 0).init.body))).toEqual({
      purpose: "sign-in",
      state: STATE,
      codeChallenge: CHALLENGE,
    });
    expect(nth(calls, 0).init.cache).toBe("no-store");
  });

  it("offers sign-in here and returns to the same handoff afterwards", () => {
    sessionState.data = null;
    const view = renderClient();

    expect(view.getByText(en.mobileAuth.signInFirst)).toBeInTheDocument();
    expect(view.getByRole("button", { name: en.mobileAuth.continueToApp })).toBeDisabled();
    const dialog = view.getByTestId("auth-dialog");
    expect(dialog).toHaveAttribute("data-dismissible", "false");
    const returnTo = new URL(dialog.getAttribute("data-callback-path") ?? "", "https://x.test");
    expect(returnTo.pathname).toBe("/mobile-auth");
    expect(Object.fromEntries(returnTo.searchParams)).toEqual({
      purpose: "sign-in",
      state: STATE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    });
  });

  it("keeps the sign-in dialog mounted while a signed-out session refetches", () => {
    // better-auth reports a refetch of an empty session as pending. The password
    // step triggers one before it asks for the two-factor code, so unmounting
    // here would reset the dialog to its password form.
    sessionState.data = null;
    const view = renderClient();
    const dialog = view.getByTestId("auth-dialog");

    sessionState.isPending = true;
    view.rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
        <MobileAuthClient purpose="sign-in" state={STATE} codeChallenge={CHALLENGE} />
      </NextIntlClientProvider>,
    );

    expect(view.getByTestId("auth-dialog")).toBe(dialog);
  });

  it("shows no sign-in dialog before the first session check finishes", () => {
    sessionState.data = null;
    sessionState.isPending = true;
    const view = renderClient();

    expect(view.queryByTestId("auth-dialog")).toBeNull();
  });

  it("issues nothing when the server refuses", async () => {
    stubIssue({ ok: false });
    const view = renderClient();

    fireEvent.click(view.getByRole("button", { name: en.mobileAuth.continueToApp }));

    await view.findByRole("alert");
    // No redirect, so the app sees a dismissed browser rather than a bad code.
    expect(replaced).toEqual([]);
  });

  it("only confirms a sign-in, without offering a change to the account", () => {
    const view = renderClient();

    expect(view.getByText(en.mobileAuth.purposeSignIn)).toBeInTheDocument();
    expect(view.queryByText("ada@example.com")).toBeNull();
    expect(api.listAccounts).not.toHaveBeenCalled();
    expect(readCapabilities).not.toHaveBeenCalledWith(true);
  });
});

describe("MobileAuthClient changes to an account", () => {
  const handoffUrl = (purpose: string) =>
    `https://openmapx.test/mobile-auth?${new URLSearchParams({
      purpose,
      state: STATE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    })}`;

  it.each(["link-provider", "add-passkey"])(
    "asks for a sign-in first for %s and comes back to the same handoff",
    (purpose) => {
      sessionState.data = null;
      const view = renderClient({ purpose });

      const callback = view.getByTestId("auth-dialog").getAttribute("data-callback-path");
      expect(`https://openmapx.test${callback}`).toBe(handoffUrl(purpose));
      expect(view.queryByRole("button", { name: en.account.connect })).toBeNull();
      expect(view.queryByRole("button", { name: en.account.addPasskey })).toBeNull();
      expect(readCapabilities).not.toHaveBeenCalledWith(true);
    },
  );

  it("connects a provider on the named account and returns to this handoff", async () => {
    const view = renderClient({ purpose: "link-provider" });
    expect(view.getByText(en.mobileAuth.purposeLinkProvider)).toBeInTheDocument();
    expect(view.getByText("ada@example.com")).toBeInTheDocument();

    const connect = view.getByRole("button", { name: en.account.connect });
    await waitFor(() => expect(connect).toBeEnabled());
    fireEvent.click(connect);

    await waitFor(() => expect(assigned).toEqual(["https://osm.test/oauth"]));
    expect(api.linkSocial).toHaveBeenCalledWith({
      provider: "openstreetmap",
      callbackURL: handoffUrl("link-provider"),
      errorCallbackURL: `${handoffUrl("link-provider")}&auth-step=connect%3Aopenstreetmap`,
      disableRedirect: true,
    });
  });

  it("asks for a new sign-in here when the last one is too old", async () => {
    api.linkSocial.mockResolvedValue({ data: null, error: { code: "FRESH_SIGN_IN_REQUIRED" } });
    const view = renderClient({ purpose: "link-provider" });

    const connect = view.getByRole("button", { name: en.account.connect });
    await waitFor(() => expect(connect).toBeEnabled());
    fireEvent.click(connect);

    const signIn = await view.findByRole("link", { name: en.account.freshSignIn.signInAgain });
    expect(signIn).toHaveAttribute(
      "href",
      `/auth/confirm?return=${encodeURIComponent("/mobile-auth?purpose=link-provider")}`,
    );
  });

  it.each(["link-provider", "add-passkey"])(
    "goes back to the app after %s without a code for this browser's session",
    async (purpose) => {
      const calls = stubIssue({ ok: true, body: { callbackCode: "code-value" } });
      const view = renderClient({ purpose });

      fireEvent.click(view.getByRole("button", { name: en.mobileAuth.continueToApp }));

      await waitFor(() => expect(replaced).toHaveLength(1));
      const callback = new URL(nth(replaced, 0));
      expect(callback.origin + callback.pathname).toBe(
        "https://openmapx.test/mobile-auth/callback",
      );
      expect(callback.searchParams.get("state")).toBe(STATE);
      expect(callback.searchParams.get("code")).toBe(ACCOUNT_CHANGE_CODE);
      // What every installed shell with this protocol accepts as a code.
      expect(ACCOUNT_CHANGE_CODE).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
      expect(calls).toEqual([]);
    },
  );

  it("adds a passkey", async () => {
    const view = renderClient({ purpose: "add-passkey" });
    expect(view.getByText(en.mobileAuth.purposeAddPasskey)).toBeInTheDocument();

    const add = view.getByRole("button", { name: en.account.addPasskey });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    expect(await view.findByText("My phone")).toBeInTheDocument();
    expect(view.getByText(en.account.passkeyAdded)).toBeInTheDocument();
  });

  describe("OpenStreetMap permissions", () => {
    const texts = en.osmContributions;
    const allow = (label: string) => `${texts.permissionAllow}: ${label}`;

    beforeEach(() => {
      api.listAccounts.mockResolvedValue({
        data: [{ id: "account-osm", providerId: "openstreetmap" }],
        error: null,
      });
    });

    it.each([
      [texts.permissionNotes, "write_notes"],
      [texts.permissionEdits, "write_api"],
    ])("asks OpenStreetMap for no more than %s", async (label, scope) => {
      capabilities.data = { ...OSM_READY, canWriteNotes: false, canWriteApi: false };
      const view = renderClient({ purpose: "link-provider" });

      fireEvent.click(await view.findByRole("button", { name: allow(label) }));

      await waitFor(() => expect(assigned).toEqual(["https://osm.test/oauth"]));
      expect(api.linkSocial).toHaveBeenCalledWith({
        provider: "openstreetmap",
        callbackURL: handoffUrl("link-provider"),
        errorCallbackURL: `${handoffUrl("link-provider")}&auth-step=connect%3Aopenstreetmap`,
        scopes: ["openid", "read_prefs", scope],
        disableRedirect: true,
      });
    });

    it("asks again for what is already allowed, which a new token would otherwise lose", async () => {
      capabilities.data = { ...OSM_READY, canWriteApi: false };
      const view = renderClient({ purpose: "link-provider" });

      fireEvent.click(await view.findByRole("button", { name: allow(texts.permissionEdits) }));

      await waitFor(() =>
        expect(api.linkSocial).toHaveBeenCalledWith(
          expect.objectContaining({
            scopes: ["openid", "read_prefs", "write_api", "write_notes"],
          }),
        ),
      );
    });

    it("counts what was allowed in another tab since the page was opened", async () => {
      capabilities.data = { ...OSM_READY, canWriteNotes: false, canWriteApi: false };
      capabilities.refetch.mockResolvedValue({ data: { ...OSM_READY, canWriteApi: false } });
      const view = renderClient({ purpose: "link-provider" });

      fireEvent.click(await view.findByRole("button", { name: allow(texts.permissionEdits) }));

      await waitFor(() =>
        expect(api.linkSocial).toHaveBeenCalledWith(
          expect.objectContaining({
            scopes: ["openid", "read_prefs", "write_api", "write_notes"],
          }),
        ),
      );
    });

    it("asks for nothing while it cannot read what is allowed", async () => {
      capabilities.data = { ...OSM_READY, canWriteApi: false };
      capabilities.refetch.mockResolvedValue({ data: capabilities.data, isError: true });
      const view = renderClient({ purpose: "link-provider" });

      fireEvent.click(await view.findByRole("button", { name: allow(texts.permissionEdits) }));

      await waitFor(() => expect(capabilities.refetch).toHaveBeenCalled());
      expect(api.linkSocial).not.toHaveBeenCalled();
    });

    it.each([
      ["map edits", { directEditingEnabled: false }],
      ["contributions", { enabled: false, directEditingEnabled: false }],
    ])("asks for nothing once the operator has switched off %s", async (_label, switchedOff) => {
      const opened = { ...OSM_READY, canWriteApi: false };
      capabilities.data = opened;
      capabilities.refetch.mockResolvedValue({ data: { ...opened, ...switchedOff } });
      const view = renderClient({ purpose: "link-provider" });

      fireEvent.click(await view.findByRole("button", { name: allow(texts.permissionEdits) }));

      await waitFor(() => expect(capabilities.refetch).toHaveBeenCalled());
      expect(api.linkSocial).not.toHaveBeenCalled();
    });

    it("shows what is already allowed and offers only the rest", async () => {
      capabilities.data = { ...OSM_READY, canWriteApi: false };
      const view = renderClient({ purpose: "link-provider" });

      const notes = (await view.findByText(texts.permissionNotes)).closest("li");
      const edits = view.getByText(texts.permissionEdits).closest("li");
      expect(notes).toHaveTextContent(`${texts.permissionNotes}${texts.permissionGiven}`);
      expect(edits).toHaveTextContent(texts.permissionMissing);
      expect(view.queryByRole("button", { name: allow(texts.permissionNotes) })).toBeNull();
      expect(view.getByRole("button", { name: allow(texts.permissionEdits) })).toBeEnabled();
      // Going back never depends on a permission.
      expect(view.getByRole("button", { name: en.mobileAuth.continueToApp })).toBeEnabled();
    });

    it("leaves out map edits where the operator has switched them off", async () => {
      capabilities.data = { ...OSM_READY, directEditingEnabled: false, canWriteApi: false };
      const view = renderClient({ purpose: "link-provider" });

      expect(await view.findByText(texts.permissionNotes)).toBeInTheDocument();
      expect(view.queryByText(texts.permissionEdits)).toBeNull();
    });

    it("shows no permission on a server without contributions", async () => {
      capabilities.data = { ...OSM_READY, enabled: false, directEditingEnabled: false };
      const view = renderClient({ purpose: "link-provider" });

      expect(await view.findByText(en.account.connected)).toBeInTheDocument();
      expect(view.queryByText(texts.permissionNotes)).toBeNull();
      expect(view.queryByText(texts.permissionEdits)).toBeNull();
    });

    it("shows no permission before OpenStreetMap is connected", async () => {
      api.listAccounts.mockResolvedValue({ data: [], error: null });
      const view = renderClient({ purpose: "link-provider" });

      await waitFor(() =>
        expect(view.getByRole("button", { name: en.account.connect })).toBeEnabled(),
      );
      expect(view.queryByText(texts.permissionNotes)).toBeNull();
      expect(readCapabilities).not.toHaveBeenCalledWith(true);
    });
  });
});

describe("MobileAuthPage query validation", () => {
  const renderPage = async (params: Record<string, string>) =>
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
        <AuthNotice />
        {await MobileAuthPage({ searchParams: Promise.resolve(params) })}
      </NextIntlClientProvider>,
    );

  it("renders the client for a well-formed request", async () => {
    const view = await renderPage({
      purpose: "sign-in",
      state: STATE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    });

    expect(view.getByRole("button", { name: en.mobileAuth.continueToApp })).toBeInTheDocument();
  });

  it.each([
    { label: "no state", params: { code_challenge: CHALLENGE, code_challenge_method: "S256" } },
    {
      label: "a short state",
      params: { state: "abc", code_challenge: CHALLENGE, code_challenge_method: "S256" },
    },
    { label: "no challenge", params: { state: STATE, code_challenge_method: "S256" } },
    {
      label: "a plain challenge method",
      params: { state: STATE, code_challenge: CHALLENGE, code_challenge_method: "plain" },
    },
    {
      label: "a non-base64url challenge",
      params: {
        state: STATE,
        code_challenge: `${"a".repeat(42)}+/=`,
        code_challenge_method: "S256",
      },
    },
  ])("refuses $label", async ({ params }) => {
    const view = await renderPage(params as Record<string, string>);

    expect(view.getByRole("alert").textContent).toBe(en.mobileAuth.invalidRequest);
  });

  it("says so when the provider sent the person back without a result", async () => {
    const params = {
      purpose: "link-provider",
      state: STATE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    };
    const returned = `${providerErrorUrl("connect", "openstreetmap")}&error=access_denied`;
    window.location.href = returned;
    const view = await renderPage({
      ...params,
      ...Object.fromEntries(new URL(returned).searchParams),
    });
    expect(
      view.getByText("Connecting your OpenStreetMap account was cancelled."),
    ).toBeInTheDocument();
    expect(view.getByText(en.mobileAuth.purposeLinkProvider)).toBeInTheDocument();
    cleanup();
    useAuthNoticeStore.getState().clear();
    window.location.href = "https://openmapx.test/mobile-auth";

    const fresh = await renderPage(params);
    expect(fresh.getByText(en.mobileAuth.purposeLinkProvider)).toBeInTheDocument();
    expect(fresh.queryByRole("alert")).toBeNull();
  });

  it("falls back to sign-in for an unknown purpose rather than honouring it", async () => {
    const calls = stubIssue({ ok: true, body: { callbackCode: "code-value" } });
    const view = await renderPage({
      purpose: "delete-account",
      state: STATE,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
    });

    expect(view.getByText(en.mobileAuth.purposeSignIn)).toBeInTheDocument();
    fireEvent.click(view.getByRole("button", { name: en.mobileAuth.continueToApp }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.parse(String(nth(calls, 0).init.body))).toEqual({
      purpose: "sign-in",
      state: STATE,
      codeChallenge: CHALLENGE,
    });
  });
});

describe("MobileAuthCallbackPage", () => {
  it("tells the user to return to the app and drops the code from the address", async () => {
    const replaceState = vi.fn();
    vi.stubGlobal("history", { replaceState });
    const view = render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
        {await MobileAuthCallbackPage()}
      </NextIntlClientProvider>,
    );

    expect(view.getByText(en.mobileAuth.callbackTitle)).toBeInTheDocument();
    expect(view.getByText(en.mobileAuth.callbackBody)).toBeInTheDocument();
    await waitFor(() =>
      expect(replaceState).toHaveBeenCalledWith(null, "", "/mobile-auth/callback"),
    );
  });
});
