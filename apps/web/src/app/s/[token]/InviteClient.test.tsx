import { ApiClientError, PANEL, useSavedPlacesStore, useSidebarStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";
import { nth } from "@/test";

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const state = vi.hoisted(() => ({ user: null as { id: string } | null, accept: vi.fn() }));
vi.mock("@/components/auth/AuthDialog", () => ({
  AuthDialog: ({ open, callbackPath }: { open: boolean; callbackPath: string }) =>
    open ? <div role="dialog">{callbackPath}</div> : null,
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: state.user ? { user: state.user } : null, isPending: false }),
  useAcceptListInvite: () => ({ mutate: state.accept, isPending: false }),
}));
const { InviteClient } = await import("./InviteClient");

const TOKEN = "abcdefghijklmnopqrst";
const renderInvite = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <InviteClient
        token={TOKEN}
        invite={{ type: "invite", name: "$favorites", icon: null, ownerName: "Alex" }}
      />
    </NextIntlClientProvider>,
  );
/** Accept and answer the request as the server would. */
const acceptWith = (answer: { listId: string } | number) => {
  fireEvent.click(screen.getByRole("button", { name: en.share.inviteAccept }));
  const [token, callbacks] = nth(state.accept.mock.calls, -1) as [
    string,
    { onSuccess: (value: unknown) => void; onError: (error: unknown) => void },
  ];
  expect(token).toBe(TOKEN);
  act(() =>
    typeof answer === "number"
      ? callbacks.onError(new ApiClientError(answer, { error: "refused" }, null))
      : callbacks.onSuccess(answer),
  );
};

beforeEach(() => {
  state.user = { id: "me" };
  vi.clearAllMocks();
  useSavedPlacesStore.getState().clearSelectedList();
  useSidebarStore.getState().closeAll();
});

it("asks a signed-out reader to sign in and returns them to the invitation", () => {
  state.user = null;
  renderInvite();
  expect(screen.getByText("Alex is sharing a list with you")).toBeInTheDocument();
  expect(screen.getByText("Favorites")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: en.share.inviteAccept })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.share.inviteSignIn }));
  expect(screen.getByRole("dialog")).toHaveTextContent(`/s/${TOKEN}`);
});

it("opens the list on the map once it is accepted", () => {
  renderInvite();
  acceptWith({ listId: "list" });
  expect(useSavedPlacesStore.getState().selectedListId).toBe("list");
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.SAVED);
  expect(router.push).toHaveBeenCalledWith("/");
});

it("explains the reader's own list and other failures, and rereads a used invitation", () => {
  renderInvite();
  acceptWith(409);
  expect(screen.getByText(en.share.inviteOwnList)).toBeInTheDocument();
  acceptWith(500);
  expect(screen.getByText(en.share.inviteFailed)).toBeInTheDocument();
  acceptWith(404);
  expect(router.refresh).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).toBeNull();
});
