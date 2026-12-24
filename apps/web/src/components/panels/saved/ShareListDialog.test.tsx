import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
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
const writes = vi.hoisted(() => ({ create: vi.fn(), revoke: vi.fn() }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useShares: () => query,
  useCreateShare: () => ({ mutate: writes.create }),
  useRotateShare: () => ({}),
  useRevokeShare: () => ({ mutate: writes.revoke }),
}));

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
    options.onSuccess({ id: "link", token: "fresh-token" }),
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
