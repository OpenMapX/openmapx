import type { FormEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAccountSettingsStore } from "@/stores/accountSettingsStore";
import { act, render, screen, userEvent } from "@/test";
import { AccountCleanupNotice } from "./AccountCleanupNotice";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const sessionState = { current: { data: null as unknown, isPending: false } };
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useSession: () => sessionState.current,
  getInitials: () => "AB",
  proxyImageUrl: (url: string) => url,
}));

vi.mock("./AuthDialog", () => ({ AuthDialog: () => null }));
vi.mock("./AccountMenu", () => ({
  AccountMenu: ({
    onOpenSettings,
    user,
  }: {
    onOpenSettings: () => void;
    user: { id: string; name?: string | null };
  }) => (
    <div data-testid="private-account-menu" data-user-id={user.id}>
      <span>{user.name}</span>
      <button type="button" onClick={onOpenSettings}>
        open account settings
      </button>
    </div>
  ),
}));
let finishDeletion: (incomplete: boolean) => void;
const accountSettingsLoads = vi.hoisted(() => ({ current: 0 }));
vi.mock("./AccountSettingsDialog", () => {
  accountSettingsLoads.current += 1;
  return {
    AccountSettingsDialog: ({
      open,
      initialSection,
      onAccountDeleted,
      user,
    }: {
      open: boolean;
      initialSection: string | null;
      onAccountDeleted: (incomplete: boolean) => void;
      user: { id: string };
    }) => {
      finishDeletion = onAccountDeleted;
      return open ? (
        <div
          data-testid="account-settings-dialog"
          data-section={initialSection ?? ""}
          data-user-id={user.id}
        />
      ) : null;
    },
  };
});
vi.mock("./ResetPasswordDialog", () => ({ ResetPasswordDialog: () => null }));

const { AccountAvatarButton } = await import("./AccountAvatarButton");
const { SessionAuthorityBoundary } = await import("@/providers/SessionAuthorityBoundary");

function AuthorityBoundAvatar() {
  return (
    <>
      <AccountCleanupNotice />
      <SessionAuthorityBoundary>
        <AccountAvatarButton />
      </SessionAuthorityBoundary>
    </>
  );
}

function signedInSession(userId: string, sessionId: string, name = `User ${userId}`) {
  return {
    user: { id: userId, name, email: `${userId}@example.test` },
    session: { id: sessionId },
  };
}

afterEach(() => {
  sessionState.current = { data: null, isPending: false };
  act(() => useAccountSettingsStore.getState().close());
});

describe("AccountAvatarButton", () => {
  it("does not load the account settings dialog until the store opens it", async () => {
    sessionState.current = {
      data: signedInSession("user-a", "session-a", "Alice"),
      isPending: false,
    };
    render(<AuthorityBoundAvatar />);
    await screen.findByTestId("private-account-menu");
    expect(accountSettingsLoads.current).toBe(0);

    act(() => useAccountSettingsStore.getState().show());

    expect(await screen.findAllByTestId("account-settings-dialog")).toHaveLength(1);
    expect(accountSettingsLoads.current).toBe(1);
  });

  it("does not submit a surrounding form when tapped", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <form
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <AuthorityBoundAvatar />
      </form>,
    );

    const account = screen.getByRole("button", { name: "map.account" });
    expect(account.getAttribute("type")).toBe("button");
    await user.click(account);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("opens one account dialog from the signed-in account menu", async () => {
    sessionState.current = {
      data: signedInSession("user-a", "session-a", "Alice"),
      isPending: false,
    };
    const user = userEvent.setup();
    render(<AuthorityBoundAvatar />);

    expect(await screen.findByTestId("private-account-menu")).toHaveAttribute(
      "data-user-id",
      "user-a",
    );
    await user.click(await screen.findByRole("button", { name: "open account settings" }));

    expect(await screen.findAllByTestId("account-settings-dialog")).toHaveLength(1);
    expect(screen.getByTestId("account-settings-dialog")).toHaveAttribute("data-section", "");
  });

  it("opens the same dialog targeted at Timeline from the shared store", async () => {
    sessionState.current = {
      data: signedInSession("user-a", "session-a", "Alice"),
      isPending: false,
    };
    render(<AuthorityBoundAvatar />);
    await screen.findByTestId("private-account-menu");

    act(() => useAccountSettingsStore.getState().show("timeline"));

    expect(await screen.findAllByTestId("account-settings-dialog")).toHaveLength(1);
    expect(screen.getByTestId("account-settings-dialog")).toHaveAttribute(
      "data-section",
      "timeline",
    );
  });

  it("closes account UI and renders a replacement identity immediately", async () => {
    sessionState.current = {
      data: signedInSession("user-a", "session-a", "Alice"),
      isPending: false,
    };
    const view = render(<AuthorityBoundAvatar />);
    await screen.findByTestId("private-account-menu");
    act(() => useAccountSettingsStore.getState().show("timeline"));

    sessionState.current = {
      data: signedInSession("user-b", "session-b", "Bob"),
      isPending: false,
    };
    view.rerender(<AuthorityBoundAvatar />);

    expect(await screen.findByTestId("private-account-menu")).toHaveAttribute(
      "data-user-id",
      "user-b",
    );
    expect(screen.queryByText("Alice")).toBeNull();
    expect(useAccountSettingsStore.getState()).toMatchObject({ open: false, section: null });
  });
});

it("shows a late cleanup failure after sign-out remounts the avatar", async () => {
  sessionState.current = { data: signedInSession("a", "s"), isPending: false };
  const view = render(<AuthorityBoundAvatar />);
  act(() => useAccountSettingsStore.getState().show());
  await screen.findByTestId("account-settings-dialog");
  const pending = finishDeletion;
  sessionState.current = { data: null, isPending: false };
  view.rerender(<AuthorityBoundAvatar />);
  expect(screen.queryByTestId("account-settings-dialog")).toBeNull();
  act(() => pending(true));
  expect(screen.getByText("account.deviceCleanupIncomplete")).toBeInTheDocument();
});
