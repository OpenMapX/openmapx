import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen, userEvent } from "@/test";
import { AdminAttentionBell } from "./AdminAttentionBell";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
const client = createTestQueryClient();
afterEach(() => {
  cleanup();
  client.clear();
  vi.unstubAllGlobals();
});
const items = Array.from({ length: 10 }, (_, index) => ({
  key: `item:${index}`,
  severity: index === 0 ? "critical" : index === 1 ? "warning" : "info",
  source: "operations",
  title: `Stored item ${index}`,
  detail: null,
  action: null,
  clearance: "condition",
  acknowledgedAt: null,
  raisedAt: "2026-11-25T10:00:00Z",
  updatedAt: "2026-11-25T10:00:00Z",
}));
it("shows the shared error badge and the first eight items in server order", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items })),
  );
  render(
    <QueryClientProvider client={client}>
      <AdminAttentionBell />
    </QueryClientProvider>,
  );
  const bell = await screen.findByRole("button", { name: "Attention: 2 unacknowledged items" });
  expect(bell.querySelector(".MuiBadge-colorError")).toHaveTextContent("2");
  await userEvent.click(bell);
  expect(screen.getAllByText(/Stored item/).map((node) => node.textContent)).toEqual(
    items.slice(0, 8).map((item) => item.title),
  );
  expect(screen.getByRole("link", { name: "Show all" })).toHaveAttribute("href", "/admin");
});
it("scrolls the items inside the popover and keeps Show all outside the scrolling area", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items })),
  );
  render(
    <QueryClientProvider client={client}>
      <AdminAttentionBell />
    </QueryClientProvider>,
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Attention: 2 unacknowledged items" }),
  );
  const scrolling = (node: Element) => {
    for (let at: Element | null = node; at; at = at.parentElement)
      if (getComputedStyle(at).overflowY === "auto") return at;
    return null;
  };
  const dialog = screen.getByRole("dialog", { name: "Needs attention" });
  const list = scrolling(screen.getByText("Stored item 0"));
  expect(list).not.toBeNull();
  expect(dialog.contains(list)).toBe(true);
  expect(list).not.toBe(dialog);
  expect(getComputedStyle(dialog).overflowY).not.toBe("auto");
  expect(list?.contains(screen.getByRole("link", { name: "Show all" }))).toBe(false);
});
it("shows an empty state without a badge", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ items: [] })),
  );
  render(
    <QueryClientProvider client={client}>
      <AdminAttentionBell />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Attention: 0 unacknowledged items" }));
  expect(await screen.findByText("Nothing needs attention.")).toBeInTheDocument();
});
it("keeps critical conditions ahead of notices even when acknowledged", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        items: items.map((item, index) => ({
          ...item,
          acknowledgedAt: index === 0 ? "2026-11-25T11:00:00Z" : null,
        })),
      }),
    ),
  );
  render(
    <QueryClientProvider client={client}>
      <AdminAttentionBell />
    </QueryClientProvider>,
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Attention: 1 unacknowledged item" }),
  );
  expect(screen.getAllByText(/Stored item/).map((node) => node.textContent)).toEqual([
    "Stored item 0",
    "Stored item 1",
    "Stored item 2",
    "Stored item 3",
    "Stored item 4",
    "Stored item 5",
    "Stored item 6",
    "Stored item 7",
  ]);
  expect(screen.queryByRole("button", { name: /Acknowledged/ })).not.toBeInTheDocument();
});
it("refetches after acknowledgement and updates the badge while retaining the critical condition", async () => {
  let acknowledged = false;
  const fetch = vi.fn(async (_input: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      acknowledged = true;
      return new Response(null, { status: 204 });
    }
    return Response.json({
      items: items.slice(0, 1).map((item) => ({
        ...item,
        acknowledgedAt: acknowledged ? "2026-11-25T11:00:00Z" : null,
      })),
    });
  });
  vi.stubGlobal("fetch", fetch);
  render(
    <QueryClientProvider client={client}>
      <AdminAttentionBell />
    </QueryClientProvider>,
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Attention: 1 unacknowledged item" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge: Stored item 0" }));
  expect(await screen.findByText(/Still active/)).toBeVisible();
  expect(screen.getByText("Stored item 0")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Acknowledge: Stored item 0" })).toBeNull();
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "GET")).toHaveLength(2);
});
it("removes a resolved item when acknowledgement returns not found", async () => {
  let resolved = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        resolved = true;
        return Response.json({ error: "Not found" }, { status: 404 });
      }
      return Response.json({ items: resolved ? [] : items.slice(0, 1) });
    }),
  );
  client.setQueryDefaults(["admin", "overview"], { gcTime: Infinity });
  client.setQueryData(["admin", "overview", "http://admin.test"], {});
  render(
    <QueryClientProvider client={client}>
      <AdminAttentionBell />
    </QueryClientProvider>,
  );
  const bell = await screen.findByRole("button", { name: "Attention: 1 unacknowledged item" });
  await userEvent.click(bell);
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge: Stored item 0" }));
  expect(await screen.findByText("Nothing needs attention.")).toBeInTheDocument();
  expect(bell).toHaveAttribute("aria-label", "Attention: 0 unacknowledged items");
  expect(client.getQueryState(["admin", "overview", "http://admin.test"])?.isInvalidated).toBe(
    true,
  );
});
