import type { AttentionItem } from "@openmapx/core/api-contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen, userEvent, waitFor } from "@/test";
import { AttentionList } from "./AttentionList";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
const clients: ReturnType<typeof createTestQueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.unstubAllGlobals();
});

function item(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key: "service-unhealthy:api",
    severity: "critical",
    source: "operations",
    title: "API is unhealthy",
    detail: "The health check failed three times.",
    action: { label: "Open service", href: "/admin/system/services/api" },
    clearance: "condition",
    acknowledgedAt: null,
    raisedAt: "2026-11-25T10:00:00Z",
    updatedAt: "2026-11-25T10:00:00Z",
    ...overrides,
  };
}
function mount(items: AttentionItem[]) {
  const client = createTestQueryClient();
  client.setDefaultOptions({ queries: { retry: false, gcTime: Infinity } });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <AttentionList items={items} />
    </QueryClientProvider>,
  );
  return client;
}

it("uses the stored title for incomplete parameters and localizes known actions and details", async () => {
  mount([
    item({ code: "service-unhealthy", params: {}, action: null }),
    item({
      key: "host-status-stale",
      code: "host-status-stale",
      params: { errorClass: "stale" },
      detail: "Stored detail",
      action: { label: "Stored label", href: "/admin/system/services" },
    }),
  ]);
  expect(screen.getByRole("button", { name: "API is unhealthy" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Open services" })).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", {
      name: /^Host status missing or stale.*openmapx services recover-due/,
    }),
  );
  expect(await screen.findByText("Last error: stale")).toBeVisible();
});

it("keeps the operation key placeholder literal in recovery instructions", async () => {
  mount([item({ code: "job-recovery-required", params: { type: "install" } })]);
  await userEvent.click(screen.getByRole("button", { name: /^A job needs recovery/ }));
  expect(await screen.findByText(/resolve --op <key> --as committed/)).toBeVisible();
});

it("gives a data job its own recovery instructions", async () => {
  mount([
    item({
      code: "job-recovery-required",
      params: { type: "transit-sync", source: "data-manager" },
    }),
  ]);
  await userEvent.click(screen.getByRole("button", { name: /^A job needs recovery/ }));
  expect(await screen.findByText(/openmapx services logs data-manager/)).toBeVisible();
  expect(screen.queryByText(/control resolve/)).not.toBeInTheDocument();
});

it("translates backup titles in German and falls back for future codes", async () => {
  const intl = await import("next-intl");
  const { default: de } = await import("@openmapx/i18n/locales/de.json");
  const locale = vi.spyOn(intl, "useLocale").mockReturnValue("de");
  const messages = vi.spyOn(intl, "useMessages").mockReturnValue(de);
  try {
    mount([
      item({ key: "backup-stale", code: "backup-stale", params: { days: 3 } }),
      item({ key: "future", code: "future", title: "Future title" }),
    ]);
    expect(screen.getByText("Seit 3 Tagen keine Sicherung")).toBeVisible();
    expect(screen.getByText("Future title")).toBeVisible();
  } finally {
    locale.mockRestore();
    messages.mockRestore();
  }
});

it.each([
  ["backup-stale", "/admin/system/backups", "Open backups"],
  ["platform-update-failed", "/admin/system/updates", "Open updates"],
  ["privacy-mail-failed", "/admin/privacy?case=0193b4a0", "Open privacy requests"],
  ["extension-incompatible", "/admin/extensions", "Open extensions"],
  ["safe-mode", "/admin/integrations", "View safe mode details"],
  [
    "privacy-setup-incomplete",
    "/admin/privacy-setup?field=legal.controller.name",
    "Open privacy setup",
  ],
])("localizes the action for %s", (code, href, label) => {
  mount([item({ code, action: { href, label: "Stored label" } })]);
  expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", href);
});

it("translates coded titles and falls back for future codes", () => {
  mount([
    item({ code: "service-unhealthy", params: { serviceId: "api" } }),
    item({ key: "future", code: "future", title: "Future title" }),
  ]);
  expect(screen.getByText("Service api is unhealthy")).toBeVisible();
  expect(screen.getByText("Future title")).toBeVisible();
});

it("shows stored text, source, severity, relative age and an expandable detail", async () => {
  mount([item()]);
  expect(screen.getByText("API is unhealthy")).toBeInTheDocument();
  expect(screen.getByText(/Source: Operations/)).toBeInTheDocument();
  expect(screen.getByText(/Raised/)).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "Critical" })).toBeInTheDocument();
  expect(screen.queryByText("The health check failed three times.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "API is unhealthy" }));
  expect(screen.getByText("The health check failed three times.")).toBeVisible();
  expect(screen.getByRole("link", { name: "Open service" })).toHaveAttribute(
    "href",
    "/admin/system/services/api",
  );
});

it.each([
  ["operations", "Source: Operations", "Quelle: Betrieb"],
  ["backups", "Source: Backups", "Quelle: Sicherungen"],
  ["updates", "Source: Updates", "Quelle: Aktualisierungen"],
  ["extensions", "Source: Extensions", "Quelle: Erweiterungen"],
  ["privacy", "Source: Privacy", "Quelle: Datenschutz"],
  ["safe-mode", "Source: Safe mode", "Quelle: Abgesicherter Modus"],
  ["demo-extension", "Source: demo-extension", "Quelle: demo-extension"],
])("names the source %s in English and German", async (source, english, german) => {
  mount([item({ source })]);
  expect(screen.getByText(new RegExp(english))).toBeInTheDocument();
  const { createTranslator } = await vi.importActual<typeof import("next-intl")>("next-intl");
  const { default: de } = await import("@openmapx/i18n/locales/de.json");
  const t = createTranslator({ locale: "de", messages: de, namespace: "adminOverview" as never });
  expect(
    (t as (key: string, values: object) => string)("attentionSource", {
      source: source === "safe-mode" ? "safeMode" : source,
    }),
  ).toBe(german);
});

it("collapses acknowledged condition items separately and hides cleared notices", async () => {
  mount([
    item({ severity: "warning", acknowledgedAt: "2026-11-25T11:00:00Z" }),
    item({
      key: "backup-restored",
      clearance: "acknowledge",
      acknowledgedAt: "2026-11-25T11:00:00Z",
      title: "Cleared notice",
    }),
  ]);
  expect(screen.queryByText("API is unhealthy")).not.toBeInTheDocument();
  expect(screen.queryByText("Cleared notice")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Acknowledged (1)" }));
  expect(screen.getByText("API is unhealthy")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Acknowledge: API is unhealthy" }),
  ).not.toBeInTheDocument();
});

it("keeps critical conditions named after acknowledgement and separates notices", () => {
  mount([
    item({ acknowledgedAt: "2026-11-25T11:00:00Z" }),
    item({ key: "event:1", severity: "info", title: "Watchdog started" }),
  ]);
  expect(screen.getByText("API is unhealthy")).toBeVisible();
  expect(screen.getByText(/Still active/)).toBeVisible();
  expect(screen.getByRole("heading", { name: "Notices" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Acknowledge: API is unhealthy" })).toBeNull();
});

it("names each acknowledgement with its item's title", () => {
  mount([item(), item({ key: "service-unhealthy:web", title: "Web is unhealthy" })]);
  expect(screen.getByRole("button", { name: "Acknowledge: API is unhealthy" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Acknowledge: Web is unhealthy" })).toBeEnabled();
});

it("acknowledges by key and invalidates the list and overview", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  const client = mount([item()]);
  const listKey = ["admin", "attention", "http://admin.test"];
  const overviewKey = ["admin", "overview", "http://admin.test"];
  client.setQueryData(listKey, [item()]);
  client.setQueryData(overviewKey, {});
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge: API is unhealthy" }));
  await waitFor(() => expect(client.getQueryState(listKey)?.isInvalidated).toBe(true));
  expect(client.getQueryState(overviewKey)?.isInvalidated).toBe(true);
  expect(fetch).toHaveBeenCalledWith(
    "http://admin.test/api/admin/attention/service-unhealthy%3Aapi/acknowledge",
    expect.objectContaining({ method: "POST", credentials: "include" }),
  );
});

it("moves focus to the row in its place, then to the list, once an acknowledged row leaves", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  const client = createTestQueryClient();
  clients.push(client);
  const api = item();
  const web = item({ key: "service-unhealthy:web", title: "Web is unhealthy" });
  const view = (items: AttentionItem[]) => (
    <QueryClientProvider client={client}>
      <AttentionList items={items} />
    </QueryClientProvider>
  );
  const { rerender } = render(view([api, web]));
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge: API is unhealthy" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const acknowledgedApi = { ...api, acknowledgedAt: "2026-11-25T11:00:00Z" };
  rerender(view([web, acknowledgedApi]));
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByText("Web is unhealthy").closest("li")),
  );
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge: Web is unhealthy" }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  rerender(view([acknowledgedApi, { ...web, acknowledgedAt: "2026-11-25T11:01:00Z" }]));
  await waitFor(() => expect(document.activeElement?.tagName).toBe("DIV"));
  expect(document.activeElement).toContainElement(screen.getByText("API is unhealthy"));
});

it("keeps a failed acknowledgement actionable and reports the failure", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "Unavailable" }, { status: 500 })),
  );
  mount([item()]);
  await userEvent.click(screen.getByRole("button", { name: "Acknowledge: API is unhealthy" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not acknowledge this item.");
  expect(screen.getByRole("button", { name: "Acknowledge: API is unhealthy" })).toBeEnabled();
});

it("refuses unsafe action links and renders a useful empty state", () => {
  mount([item({ action: { label: "Unsafe", href: "javascript:alert(1)" } })]);
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  cleanup();
  mount([]);
  expect(screen.getByText("Nothing needs attention.")).toBeInTheDocument();
});
