import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { AdminDraftContext } from "@/lib/admin/AdminDraftProvider";
import { AdminDraftStore } from "@/lib/admin/adminDraftStore";
import { cleanup, createTestQueryClient, render, screen, userEvent } from "@/test";
import fixtures from "../../../../e2e/admin-fixtures.json";
import { AdminAttentionBell } from "../attention/AdminAttentionBell";
import { AdminToastProvider } from "../shared/AdminToast";
import { AdminOverview } from "./AdminOverview";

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
it("renders the attention list with expandable detail, acknowledgement and credentials separately", async () => {
  const item = fixtures["/api/admin/overview"].attention[1];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === "/api/admin/attention") return Response.json({ items: [item] });
      if (path === "/api/admin/overview")
        return Response.json({ ...fixtures[path], attention: [item] });
      return Response.json((fixtures as Record<string, unknown>)[path]);
    }),
  );
  render(
    <QueryClientProvider client={client}>
      <AdminToastProvider>
        <AdminOverview />
      </AdminToastProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("button", { name: item?.title })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: `Acknowledge: ${item?.title}` })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: item?.title }));
  expect(screen.getByText(item?.detail ?? "")).toBeVisible();
  expect(screen.getByText("Credentials Overview")).toBeInTheDocument();
});

it.each([false, true])(
  "shares overview reads with the bell and refreshes acknowledgement with a draft: %s",
  async (dirty) => {
    const drafts = new AdminDraftStore();
    drafts.bind({ apiUrl: "http://admin.test", actorId: "admin", role: "admin" });
    drafts.reconcile("settings", { label: "before" }, ["label"]);
    if (dirty) drafts.update("settings", { label: "edited" });
    const item = fixtures["/api/admin/overview"].attention[1];
    let acknowledged = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (init?.method === "POST") {
          acknowledged = true;
          return new Response(null, { status: 204 });
        }
        if (path === "/api/admin/attention") return Response.json({ items: [] });
        if (path === "/api/admin/overview")
          return Response.json({ ...fixtures[path], attention: acknowledged ? [] : [item] });
        return Response.json((fixtures as Record<string, unknown>)[path]);
      }),
    );
    client.setQueryData(["admin", "attention", "http://admin.test"], []);
    render(
      <QueryClientProvider client={client}>
        <AdminDraftContext.Provider value={drafts}>
          <AdminToastProvider>
            <AdminAttentionBell />
            <AdminOverview />
          </AdminToastProvider>
        </AdminDraftContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole("button", { name: item?.title })).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "Attention: 1 unacknowledged item" }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: `Acknowledge: ${item?.title}` }));
    expect(await screen.findByText("Nothing needs attention.")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Attention: 0 unacknowledged items" }),
    ).toBeInTheDocument();
    expect(drafts.dirtyCount()).toBe(dirty ? 1 : 0);
  },
);
