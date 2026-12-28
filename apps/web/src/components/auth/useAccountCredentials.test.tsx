import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthRoute, SystemAuthOutcome } from "@/lib/mobile/useSystemAuth";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const api = vi.hoisted(() => ({
  linkSocial: vi.fn(),
  listAccounts: vi.fn(),
  addPasskey: vi.fn(),
  listUserPasskeys: vi.fn(),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  authClient: {
    linkSocial: api.linkSocial,
    listAccounts: api.listAccounts,
    passkey: { addPasskey: api.addPasskey, listUserPasskeys: api.listUserPasskeys },
  },
}));

const systemAuth = { route: "in-page" as AuthRoute, runSystemAuth: vi.fn() };
vi.mock("@/lib/mobile/useSystemAuth", () => ({
  useSystemAuth: () => ({
    routeFor: () => systemAuth.route,
    runSystemAuth: systemAuth.runSystemAuth,
  }),
}));

const { useAccountCredentials } = await import("./useAccountCredentials");

const OSM_ACCOUNT = { id: "account-osm", providerId: "openstreetmap" };
const OLD_KEY = { id: "key-old", name: "Old" };
const NEW_KEY = { id: "key-new", name: "New" };

beforeEach(() => {
  vi.resetAllMocks();
  systemAuth.route = "in-page";
  api.linkSocial.mockResolvedValue({ data: {}, error: null });
  api.listAccounts.mockResolvedValue({ data: [], error: null });
  api.listUserPasskeys.mockResolvedValue({ data: [OLD_KEY], error: null });
  api.addPasskey.mockResolvedValue({ data: NEW_KEY, error: null });
});

async function openAccount(callbackPath?: string) {
  const onMessage = vi.fn();
  const { result, unmount } = renderHook(() =>
    useAccountCredentials("user-a", onMessage, callbackPath),
  );
  await waitFor(() => {
    expect(result.current.providersBusy).toBe(false);
    expect(result.current.passkeysBusy).toBe(false);
  });
  return { result, onMessage, unmount };
}

const link = (result: { current: ReturnType<typeof useAccountCredentials> }) =>
  act(() => result.current.linkProvider("openstreetmap", "OpenStreetMap"));

describe("useAccountCredentials in a browser", () => {
  it("connects and adds passkeys in the page", async () => {
    const { result, onMessage } = await openAccount();

    await link(result);
    await act(() => result.current.addPasskey());

    expect(api.linkSocial).toHaveBeenCalledWith({
      provider: "openstreetmap",
      callbackURL: window.location.origin,
      errorCallbackURL: `${window.location.origin}/?auth-step=connect%3Aopenstreetmap`,
      disableRedirect: true,
    });
    expect(result.current.passkeys).toEqual([OLD_KEY, NEW_KEY]);
    expect(onMessage).toHaveBeenLastCalledWith({ type: "success", text: "account.passkeyAdded" });
    expect(systemAuth.runSystemAuth).not.toHaveBeenCalled();
  });

  it("returns to the hosting page, also when the provider refuses", async () => {
    const { result } = await openAccount("/mobile-auth?purpose=link-provider");

    await link(result);

    const handoff = `${window.location.origin}/mobile-auth?purpose=link-provider`;
    expect(api.linkSocial).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackURL: handoff,
        errorCallbackURL: `${handoff}&auth-step=connect%3Aopenstreetmap`,
      }),
    );
  });
});

// Connecting an account again would replace its token and lose its permissions.
describe.each<AuthRoute>(["in-page", "system-browser"])(
  "useAccountCredentials before it connects a provider (%s)",
  (route) => {
    const unreadable = { data: null, error: { status: 500 } };
    const none = { data: [], error: null };
    const connects = () => [...api.linkSocial.mock.calls, ...systemAuth.runSystemAuth.mock.calls];

    beforeEach(() => {
      systemAuth.route = route;
      systemAuth.runSystemAuth.mockResolvedValue("cancelled");
    });

    it.each([
      ["could not be read", unreadable],
      ["did not have it yet", none],
    ])("only shows a provider connected by now when the first list %s", async (_label, first) => {
      api.listAccounts.mockResolvedValueOnce(first);
      const { result, onMessage } = await openAccount();
      api.listAccounts.mockResolvedValue({ data: [OSM_ACCOUNT], error: null });

      await link(result);

      expect(result.current.linkedAccounts).toEqual([OSM_ACCOUNT]);
      expect(connects()).toEqual([]);
      expect(onMessage).toHaveBeenLastCalledWith(null);
      expect(result.current.providersBusy).toBe(false);
    });

    it("connects a provider that is not connected", async () => {
      api.listAccounts.mockResolvedValueOnce(unreadable);
      const { result } = await openAccount();

      await link(result);

      expect(connects()).toHaveLength(1);
    });

    it.each([
      ["still", unreadable],
      ["now", none],
    ])("connects nothing while the list %s cannot be read", async (_label, first) => {
      api.listAccounts.mockResolvedValueOnce(first).mockResolvedValue(unreadable);
      const { result, onMessage } = await openAccount();

      await link(result);

      expect(connects()).toEqual([]);
      expect(onMessage).toHaveBeenLastCalledWith({
        type: "error",
        text: "account.unexpectedError",
      });
    });
  },
);

describe("useAccountCredentials in the installed app", () => {
  beforeEach(() => {
    systemAuth.route = "system-browser";
  });

  it.each([
    ["passkeys", api.listUserPasskeys],
    ["connected accounts", api.listAccounts],
  ])("opens no browser when the account is closed while its %s are read", async (list, read) => {
    read.mockResolvedValueOnce({ data: null, error: { status: 500 } });
    const { result, unmount } = await openAccount();
    const answer = Promise.withResolvers<{ data: never[]; error: null }>();
    read.mockReturnValue(answer.promise);

    const { addPasskey, linkProvider } = result.current;
    const attempt =
      list === "passkeys" ? addPasskey() : linkProvider("openstreetmap", "OpenStreetMap");
    unmount();
    answer.resolve({ data: [], error: null });
    await attempt;

    expect(systemAuth.runSystemAuth).not.toHaveBeenCalled();
  });

  // A closed browser reports a cancellation although the change was made there.
  it.each<SystemAuthOutcome>(["ok", "cancelled"])(
    "shows a provider connected in the system browser after the outcome %s",
    async (outcome) => {
      const { result, onMessage } = await openAccount();
      systemAuth.runSystemAuth.mockImplementation(async () => {
        api.listAccounts.mockResolvedValue({ data: [OSM_ACCOUNT], error: null });
        return outcome;
      });

      await link(result);

      expect(systemAuth.runSystemAuth).toHaveBeenCalledWith("link-provider");
      expect(api.linkSocial).not.toHaveBeenCalled();
      expect(result.current.linkedAccounts).toEqual([OSM_ACCOUNT]);
      expect(result.current.providersBusy).toBe(false);
      expect(onMessage).toHaveBeenLastCalledWith(null);
    },
  );

  it.each<SystemAuthOutcome>(["ok", "cancelled"])(
    "shows a passkey added in the system browser after the outcome %s",
    async (outcome) => {
      const { result, onMessage } = await openAccount();
      systemAuth.runSystemAuth.mockImplementation(async () => {
        api.listUserPasskeys.mockResolvedValue({ data: [OLD_KEY, NEW_KEY], error: null });
        return outcome;
      });

      await act(() => result.current.addPasskey());

      expect(systemAuth.runSystemAuth).toHaveBeenCalledWith("add-passkey");
      expect(api.addPasskey).not.toHaveBeenCalled();
      expect(result.current.passkeys).toEqual([OLD_KEY, NEW_KEY]);
      expect(onMessage).toHaveBeenLastCalledWith({
        type: "success",
        text: "account.passkeyAdded",
      });
    },
  );

  // "ok" without a change is what a browser signed in to another account looks like.
  it.each<[SystemAuthOutcome, string, string]>([
    ["ok", "account.failedLink", "account.failedAddPasskey"],
    ["failed", "account.failedLink", "account.failedAddPasskey"],
    ["cancelled", "mobileAuth.changeCancelled", "mobileAuth.changeCancelled"],
    ["unsupported", "mobileAuth.changeUnsupported", "mobileAuth.changeUnsupported"],
  ])("says so when nothing changed after the outcome %s", async (outcome, linkText, keyText) => {
    systemAuth.runSystemAuth.mockResolvedValue(outcome);
    const { result, onMessage } = await openAccount();

    await link(result);
    expect(onMessage).toHaveBeenLastCalledWith({ type: "error", text: linkText });

    await act(() => result.current.addPasskey());
    expect(onMessage).toHaveBeenLastCalledWith({ type: "error", text: keyText });
  });

  it.each([
    ["could not be read", { data: null, error: { status: 500 } }],
    ["did not have it yet", { data: [], error: null }],
  ])("takes no older passkey for a new one when the first list %s", async (_label, first) => {
    api.listUserPasskeys.mockResolvedValueOnce(first);
    systemAuth.runSystemAuth.mockResolvedValue("cancelled");
    const { result, onMessage } = await openAccount();

    await act(() => result.current.addPasskey());

    expect(result.current.passkeys).toEqual([OLD_KEY]);
    expect(onMessage).toHaveBeenLastCalledWith({
      type: "error",
      text: "mobileAuth.changeCancelled",
    });
    expect(onMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
  });

  it("does not open the browser while the passkeys of the account cannot be read", async () => {
    api.listUserPasskeys.mockResolvedValue({ data: null, error: { status: 500 } });
    const { result, onMessage } = await openAccount();

    await act(() => result.current.addPasskey());

    expect(systemAuth.runSystemAuth).not.toHaveBeenCalled();
    expect(onMessage).toHaveBeenLastCalledWith({ type: "error", text: "account.unexpectedError" });
    expect(result.current.passkeysBusy).toBe(false);
  });

  it("does not try in an app that cannot come back from the browser", async () => {
    systemAuth.route = "external-browser-only";
    const { result, onMessage } = await openAccount();

    await link(result);
    expect(onMessage).toHaveBeenLastCalledWith({
      type: "error",
      text: "mobileAuth.changeNeedsUpdate",
    });
    onMessage.mockClear();
    await act(() => result.current.addPasskey());
    expect(onMessage).toHaveBeenLastCalledWith({
      type: "error",
      text: "mobileAuth.changeNeedsUpdate",
    });
    expect(systemAuth.runSystemAuth).not.toHaveBeenCalled();
    expect(api.linkSocial).not.toHaveBeenCalled();
    expect(api.addPasskey).not.toHaveBeenCalled();
  });
});
