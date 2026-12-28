import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthNoticeStore } from "@/stores/authNoticeStore";
import { act, render, screen, userEvent, waitFor } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const signOut = vi.fn();
const session = { value: { data: { session: { id: "session-a" } } as unknown } };
const disconnect = vi.fn();
const clearKeypair = vi.fn();
const removeQueries = vi.fn();
const clearWebStorage = vi.fn();

vi.mock("@openmapx/core", () => ({
  ACCOUNT_SESSIONS_QUERY_KEY: "account-sessions",
  SHARES_QUERY_KEY: "shares",
  authClient: { signOut, $store: { atoms: { session } } },
  getInitials: () => "AA",
  proxyImageUrl: (url: string) => url,
}));
vi.mock("@openmapx/mangrove-react", () => ({
  useMangroveSigner: () => ({ controller: { disconnect } }),
  MANGROVE_KEYPAIR_QUERY_KEY: ["mangrove-keypair"],
  useKeypairStore: { getState: () => ({ clear: clearKeypair }) },
}));
vi.mock("@/lib/signOutStorage", () => ({ clearSignOutWebStorage: clearWebStorage }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ removeQueries }),
}));
beforeEach(() => {
  vi.clearAllMocks();
  useAuthNoticeStore.getState().clear();
  session.value = { data: { session: { id: "session-a" } } };
  signOut.mockResolvedValue({ data: { success: true }, error: null });
  disconnect.mockResolvedValue(undefined);
});

async function renderAndSignOut() {
  const { AccountMenu } = await import("./AccountMenu");
  const user = userEvent.setup();
  render(
    <AccountMenu
      anchorEl={document.body}
      onClose={vi.fn()}
      user={{
        id: "user-a",
        name: "Ada",
        email: "ada@example.test",
        emailVerified: true,
        createdAt: new Date("2026-08-24T00:00:00Z"),
        updatedAt: new Date("2026-08-24T00:00:00Z"),
        twoFactorEnabled: false,
        role: "user",
        banned: false,
        banReason: null,
        banExpires: null,
      }}
      onOpenSettings={vi.fn()}
    />,
  );
  await user.click(screen.getByRole("menuitem", { name: "account.signOut" }));
}

describe("AccountMenu sign-out", () => {
  it("clears secrets immediately and logs out after a bounded revocation wait", async () => {
    disconnect.mockImplementation(() => new Promise(() => {}));

    await renderAndSignOut();

    expect(clearKeypair).toHaveBeenCalledTimes(1);
    expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["mangrove-keypair"] });
    expect(signOut).not.toHaveBeenCalled();
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(clearWebStorage).toHaveBeenCalledTimes(1));
    expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["shares"] });
    expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["account-sessions"] });
    expect(useAuthNoticeStore.getState().notice).toBeNull();
  });

  it.each([
    ["is refused", () => signOut.mockResolvedValue({ data: null, error: { status: 503 } })],
    ["does not reach the server", () => signOut.mockRejectedValue(new TypeError("offline"))],
  ])("says so and keeps the draft when it %s", async (_label, fail) => {
    fail();

    await renderAndSignOut();

    await waitFor(() =>
      expect(useAuthNoticeStore.getState().notice).toEqual({ kind: "sign-out-failed" }),
    );
    expect(clearKeypair).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(clearWebStorage).not.toHaveBeenCalled();
    expect(removeQueries).toHaveBeenCalledTimes(1);

    let answer = (_: unknown) => {};
    signOut.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await userEvent.click(screen.getByRole("menuitem", { name: "account.signOut" }));
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(2));
    expect(useAuthNoticeStore.getState().notice).toEqual({ kind: "sign-out-failed" });

    answer({ data: { success: true }, error: null });
    await waitFor(() => expect(clearWebStorage).toHaveBeenCalledTimes(1));
    expect(useAuthNoticeStore.getState().notice).toBeNull();
  });

  it("leaves other notices alone", async () => {
    useAuthNoticeStore.getState().show({ kind: "provider-expired" });
    await renderAndSignOut();
    await waitFor(() => expect(clearWebStorage).toHaveBeenCalledTimes(1));
    expect(useAuthNoticeStore.getState().notice).toEqual({ kind: "provider-expired" });
  });

  it("does not sign out somebody who signed in during the revocation wait", async () => {
    let revoked = () => {};
    disconnect.mockReturnValue(new Promise<void>((resolve) => (revoked = resolve)));
    await renderAndSignOut();
    expect(disconnect).toHaveBeenCalledTimes(1);

    session.value = { data: { session: { id: "session-b" } } };
    await act(async () => revoked());

    expect(signOut).not.toHaveBeenCalled();
    expect(clearWebStorage).not.toHaveBeenCalled();
    expect(useAuthNoticeStore.getState().notice).toBeNull();
  });

  it.each([
    ["a failure after the session ended", null, { data: null, error: { status: 503 } }],
    [
      "a success after somebody else signed in",
      { session: { id: "session-b" } },
      { data: { success: true }, error: null },
    ],
  ])("ignores %s", async (_label, data, result) => {
    let answer = (_: unknown) => {};
    signOut.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await renderAndSignOut();
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));

    session.value = { data };
    await act(async () => answer(result));

    expect(useAuthNoticeStore.getState().notice).toBeNull();
    expect(clearWebStorage).not.toHaveBeenCalled();
  });
});
