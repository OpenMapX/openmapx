import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { AdminDraftContext } from "@/lib/admin/adminDraftContext";
import { AdminDraftStore } from "@/lib/admin/adminDraftStore";
import type { AdminNavigationAccess } from "@/lib/admin/adminNavigation";
import { cleanup, createTestQueryClient, render, screen, userEvent } from "@/test";
import fixtures from "../../../../e2e/admin-fixtures.json";
import { AdminAttentionBell } from "../attention/AdminAttentionBell";
import { AdminNavigationContext } from "../shared/AdminNavigationContext";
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
  expect(screen.getByRole("heading", { name: "Integration credentials" })).toBeVisible();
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

function mountOverview(
  respond: (path: string) => Response | Promise<Response>,
  access: AdminNavigationAccess = { role: "admin", selfHosted: true },
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => respond(new URL(input).pathname)),
  );
  render(
    <QueryClientProvider client={client}>
      <AdminNavigationContext.Provider value={access}>
        <AdminOverview />
      </AdminNavigationContext.Provider>
    </QueryClientProvider>,
  );
}

const fixture = (path: string) => Response.json((fixtures as Record<string, unknown>)[path]);

it("links to the correct diagnostics, credentials, audit and job views", async () => {
  mountOverview(fixture);
  expect(await screen.findByRole("link", { name: /GraphHopper routing/ })).toHaveAttribute(
    "href",
    "/admin/integrations/routing-graphhopper?tab=credentials",
  );
  expect(screen.getByRole("link", { name: "Storage and diagnostics" })).toHaveAttribute(
    "href",
    "/admin/system/health",
  );
  expect(screen.getByRole("link", { name: "Public status" })).toHaveAttribute("href", "/status");
  expect(screen.getByRole("link", { name: "View audit log" })).toHaveAttribute(
    "href",
    "/admin/activity?tab=audit",
  );
  expect(screen.getByRole("link", { name: "View all jobs" })).toHaveAttribute(
    "href",
    "/admin/activity?tab=jobs",
  );
  expect(screen.getByRole("link", { name: /Restart service/ })).toHaveAttribute(
    "href",
    "/admin/activity?tab=jobs&job=job-7f3a&jobSource=application&returnTo=%2Fadmin",
  );
  await userEvent.click(screen.getByRole("link", { name: /System health/ }));
  expect(screen.getByRole("region", { name: "Needs attention" })).toHaveFocus();
  expect(screen.queryByRole("button", { name: "Reload integrations" })).toBeNull();
});

it.each([
  { role: "admin", selfHosted: false },
  { role: "user", selfHosted: true },
])("keeps host diagnostics out of the summary for %o", async (access) => {
  mountOverview(fixture, access);
  expect(await screen.findByRole("link", { name: "Public status" })).toHaveAttribute(
    "href",
    "/status",
  );
  expect(screen.queryByRole("link", { name: "Storage and diagnostics" })).toBeNull();
  expect(screen.queryByRole("link", { name: /^Services/ })).not.toBeInTheDocument();
});

it("distinguishes a pending or failed credential request from a confirmed result and can retry", async () => {
  let fail!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    fail = resolve;
  });
  let attempts = 0;
  mountOverview((path) => {
    if (path !== "/api/admin/credentials") return fixture(path);
    attempts += 1;
    return attempts === 1 ? pending : fixture(path);
  });
  expect(await screen.findByText("Loading credentials…")).toBeVisible();
  expect(screen.queryByText(/all configured|no missing/i)).not.toBeInTheDocument();
  fail(Response.json({ error: "Unavailable" }, { status: 500 }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load credentials summary.");
  expect(screen.queryByText(/all configured|no missing/i)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("link", { name: /GraphHopper routing/ })).toBeVisible();
  expect(attempts).toBe(2);
});

it("distinguishes a credential-free installation from a fully configured one", async () => {
  mountOverview((path) =>
    path === "/api/admin/credentials"
      ? Response.json({ secretsConfigured: true, credentials: [] })
      : fixture(path),
  );
  expect(await screen.findByText("No integrations use credentials.")).toBeVisible();
  expect(screen.queryByText(/all configured|no missing/i)).not.toBeInTheDocument();
});

it("retains the page title and a retry path when the main request fails", async () => {
  let first = true;
  mountOverview((path) => {
    if (path === "/api/admin/overview" && first) {
      first = false;
      return Response.json({ error: "Unavailable" }, { status: 500 });
    }
    return fixture(path);
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load overview data.");
  expect(screen.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("heading", { name: "Needs attention" })).toBeVisible();
});

it("keeps all missing credential rows reachable with the vault guidance", async () => {
  const credentials = Array.from({ length: 4 }, (_, index) => ({
    ...fixtures["/api/admin/credentials"].credentials[1],
    integrationId: `provider-${index}`,
    name: `Provider ${index}`,
  }));
  mountOverview((path) =>
    path === "/api/admin/credentials"
      ? Response.json({ secretsConfigured: false, credentials })
      : fixture(path),
  );
  expect(await screen.findByText("OPENMAPX_SECRETS_KEY_FILE")).toBeVisible();
  expect(screen.getAllByRole("link", { name: /Provider/ })).toHaveLength(3);
  await userEvent.click(screen.getByRole("button", { name: "Show 1 more" }));
  expect(screen.getByRole("link", { name: /Provider 3/ })).toHaveAttribute(
    "href",
    "/admin/integrations/provider-3?tab=credentials",
  );
  await userEvent.click(screen.getByRole("button", { name: "Show less" }));
  expect(screen.queryByRole("link", { name: /Provider 3/ })).not.toBeInTheDocument();
});

it("marks retained overview data as stale and withdraws the all-clear on a failed refresh", async () => {
  let failing = false;
  mountOverview((path) => {
    if (path !== "/api/admin/overview") return fixture(path);
    if (failing) return Response.json({ error: "Unavailable" }, { status: 500 });
    return Response.json({
      ...fixtures[path],
      attention: [],
      systemHealth: { status: "pass", unhealthyCount: 0 },
    });
  });
  expect(await screen.findByText(/No open warnings/)).toBeVisible();
  failing = true;
  await client.invalidateQueries({ queryKey: ["admin", "overview", "http://admin.test"] });
  expect(await screen.findByRole("alert")).toHaveTextContent("Showing the last available data");
  expect(screen.queryByText(/No open warnings|Nothing needs attention/)).not.toBeInTheDocument();
});

it("withdraws a clean credential summary on a failed refresh", async () => {
  let failing = false;
  mountOverview((path) => {
    if (path !== "/api/admin/credentials") return fixture(path);
    if (failing) return Response.json({ error: "Unavailable" }, { status: 500 });
    return Response.json({
      secretsConfigured: true,
      credentials: fixtures[path].credentials.map((entry) => ({ ...entry, missingCredentials: 0 })),
    });
  });
  expect(await screen.findByText(/No missing credentials/)).toBeVisible();
  failing = true;
  await client.invalidateQueries({ queryKey: ["admin", "credentials", "http://admin.test"] });
  expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load credentials summary.");
  expect(screen.queryByText(/No missing credentials/)).not.toBeInTheDocument();
});

it("keeps health reachable while the deployment mode is unresolved", async () => {
  mountOverview(
    (path) =>
      path === "/api/admin/overview"
        ? Response.json({ ...fixtures[path], services: null })
        : fixture(path),
    { role: "admin", selfHosted: null },
  );
  expect(await screen.findByRole("link", { name: "Storage and diagnostics" })).toHaveAttribute(
    "href",
    "/admin/system/health",
  );
});
