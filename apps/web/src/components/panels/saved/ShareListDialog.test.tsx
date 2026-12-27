import type { ListGrant } from "@openmapx/core";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { ShareListDialog } from "./ShareListDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
const query = vi.hoisted(() => ({
  data: undefined as
    | { id: string; targetId: string; createdAt: string; expiresAt: null; mode: string }[]
    | undefined,
  isPending: true,
  isFetching: true,
  isError: false,
  fetchStatus: "fetching",
  refetch: vi.fn(),
}));
const writes = vi.hoisted(() => ({
  create: vi.fn(),
  rotate: vi.fn(),
  revoke: vi.fn(),
  removeAccess: vi.fn(),
}));
const grants = vi.hoisted(() => ({ data: [] as ListGrant[] }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useShares: () => query,
  useCreateShare: () => ({ mutate: writes.create }),
  useListGrants: () => grants,
  useRotateShare: () => ({ mutate: writes.rotate }),
  useRevokeShare: () => ({ mutate: writes.revoke }),
  useRevokeListGrant: () => ({ mutate: writes.removeAccess }),
}));
const answered = { isPending: false, isFetching: false, isError: false, fetchStatus: "idle" };
const link = (mode: string) => ({
  id: mode,
  targetId: "a",
  createdAt: "2026-01-01",
  expiresAt: null,
  mode,
});
beforeEach(() => {
  grants.data = [];
});

it("only says there are no links after an answer and keeps links on failed refresh", () => {
  const view = () => <ShareListDialog open listId="a" listName="Trip" onClose={vi.fn()} />;
  const { rerender } = render(view());
  expect(screen.getByRole("progressbar")).toBeVisible();
  expect(screen.queryByText("share.noLinks")).toBeNull();
  Object.assign(query, { isPending: false, isFetching: false, isError: true, fetchStatus: "idle" });
  rerender(view());
  expect(screen.queryByText("share.noLinks")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
  expect(query.refetch).toHaveBeenCalledOnce();
  query.isError = false;
  query.data = [];
  rerender(view());
  expect(screen.getByText("share.noLinks")).toBeVisible();
  query.data = [
    { id: "link", targetId: "a", createdAt: "2026-01-01", expiresAt: null, mode: "live" },
  ];
  query.isError = true;
  rerender(view());
  expect(screen.getByText("common.refreshFailed")).toBeVisible();
  expect(screen.getByRole("button", { name: "share.revokeLink" })).toBeVisible();
});

it("asks before deleting a link and then stops offering its address", () => {
  Object.assign(query, {
    data: [{ id: "link", targetId: "a", createdAt: "2026-01-01", expiresAt: null, mode: "live" }],
    isPending: false,
    isFetching: false,
    isError: false,
    fetchStatus: "idle",
  });
  writes.create.mockImplementation((_input, options) =>
    options.onSuccess({ token: "fresh-token", share: { id: "link", mode: "live" } }),
  );
  writes.revoke.mockImplementation((_id, options) => {
    options.onSuccess();
    options.onSettled();
  });
  render(<ShareListDialog open listId="a" listName="Trip" onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "share.createLink" }));
  expect(screen.getByDisplayValue(/fresh-token/)).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "share.revokeLink" }));
  expect(writes.revoke).not.toHaveBeenCalled();
  const question = screen.getByRole("dialog", { name: "share.revokeTitle" });
  fireEvent.click(within(question).getByRole("button", { name: "share.revokeLink" }));
  expect(writes.revoke).toHaveBeenCalledWith("link", expect.anything());
  expect(screen.queryByDisplayValue(/fresh-token/)).toBeNull();
});

it("shows a new link only below the type that describes it", () => {
  Object.assign(query, answered, { data: [link("live"), link("invite")] });
  writes.create.mockImplementation((input, options) =>
    options.onSuccess({ token: "fresh-token", share: { id: "live", mode: input.mode } }),
  );
  writes.rotate.mockImplementation((_id, options) => {
    options.onSuccess({ token: "reset-token" });
    options.onSettled();
  });
  render(<ShareListDialog open listId="a" listName="Trip" onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "share.createLink" }));
  expect(screen.getByDisplayValue(/fresh-token/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "share.modeInvite" }));
  expect(screen.queryByDisplayValue(/fresh-token/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "share.modeLive" }));
  fireEvent.click(nth(screen.getAllByRole("button", { name: "share.rotateLink" }), 1));
  const question = screen.getByRole("dialog", { name: "share.rotateTitle" });
  fireEvent.click(within(question).getByRole("button", { name: "share.rotateLink" }));
  expect(screen.getByDisplayValue(/reset-token/)).toBeVisible();
  expect(screen.getByText("share.modeInviteHint")).toBeVisible();
});

it("creates an invitation and asks before it ends someone's access", () => {
  Object.assign(query, answered, { data: [link("invite")] });
  grants.data = [
    { id: "grant", listId: "a", recipientName: "Alex", createdAt: "2026-01-01" },
    { id: "other", listId: "b", recipientName: "Robin", createdAt: "2026-01-01" },
  ];
  render(<ShareListDialog open listId="a" listName="Trip" onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "share.modeInvite" }));
  fireEvent.click(screen.getByRole("button", { name: "share.createLink" }));
  expect(writes.create).toHaveBeenLastCalledWith(
    { targetType: "list", targetId: "a", mode: "invite", expiresInDays: 7 },
    expect.anything(),
  );
  expect(screen.getByText("Alex")).toBeVisible();
  expect(screen.queryByText("Robin")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "share.removeAccessOf" }));
  expect(writes.removeAccess).not.toHaveBeenCalled();
  const question = screen.getByRole("dialog", { name: "share.removeAccessTitle" });
  fireEvent.click(within(question).getByRole("button", { name: "share.removeAccess" }));
  expect(writes.removeAccess).toHaveBeenCalledWith("grant", expect.anything());
});

it("keeps invitation expiry separate from public links and allows Never", () => {
  Object.assign(query, answered, { data: [] });
  render(<ShareListDialog open listId="a" listName="Trip" onClose={vi.fn()} />);
  const expiry = () => screen.getByRole("combobox");
  const select = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

  expect(expiry()).toHaveTextContent("share.expiryNever");
  select("share.modeInvite");
  expect(expiry()).toHaveTextContent("share.expiryWeek");
  select("share.modeSnapshot");
  expect(expiry()).toHaveTextContent("share.expiryNever");
  fireEvent.mouseDown(expiry());
  fireEvent.click(screen.getByRole("option", { name: "share.expiryDay" }));

  select("share.modeInvite");
  expect(expiry()).toHaveTextContent("share.expiryWeek");
  fireEvent.mouseDown(expiry());
  fireEvent.click(screen.getByRole("option", { name: "share.expiryNever" }));
  select("share.createLink");
  expect(writes.create).toHaveBeenLastCalledWith(
    { targetType: "list", targetId: "a", mode: "invite" },
    expect.anything(),
  );
  select("share.modeSnapshot");
  expect(expiry()).toHaveTextContent("share.expiryDay");
});
