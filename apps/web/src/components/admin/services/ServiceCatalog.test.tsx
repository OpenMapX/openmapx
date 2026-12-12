import { SERVICE_ACTIONS } from "@openmapx/core/ops";
import { en } from "@openmapx/i18n";
import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminJobEffectsProvider } from "@/lib/admin/adminJobEffects";
import { act, cleanup, createTestQueryClient, fireEvent, render, screen, within } from "@/test";
import { CatalogFilterProvider } from "../shared/CatalogFilterState";
import { ServiceCatalog } from "./ServiceCatalog";

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => vi.fn() }));

const actions = Object.fromEntries(
  SERVICE_ACTIONS.map((action) => [
    action,
    { available: true, execution: "direct", reason: null, workflow: null },
  ]),
);

function service(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `Service ${id}`,
    version: "1.0.0",
    quality: "built-in",
    provides: [],
    consumes: [],
    enabled: true,
    isBuiltIn: true,
    status: "running",
    health: "none",
    restartCount: 0,
    startedAt: "2026-11-25T08:00:00.000Z",
    drift: "current",
    actions,
    ...overrides,
  };
}

function serve(services: ReturnType<typeof service>[]) {
  const listRequests: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/api/admin/services/presets") return Response.json({ presets: [] });
    if (url.pathname === "/api/admin/services") {
      listRequests.push(url.pathname);
      return Response.json({
        acquisition: { state: "available", reason: null },
        services,
        capabilityInventory: { recognized: [], unrecognized: [] },
        summary: { running: services.length, stopped: 0, unknown: 0, total: services.length },
      });
    }
    return Response.json({ error: "No fixture" }, { status: 404 });
  });
  return listRequests;
}

const caches: ReturnType<typeof createTestQueryClient>[] = [];
function mount() {
  const qc = createTestQueryClient();
  caches.push(qc);
  render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider locale="en" messages={en}>
        <AdminJobEffectsProvider>
          <ServiceCatalog />
        </AdminJobEffectsProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

function row(name: string) {
  const link = screen.getByRole("link", { name });
  const element = link.closest("tr");
  if (!element) throw new Error(`No row for ${name}`);
  return within(element);
}

afterEach(() => {
  cleanup();
  for (const qc of caches.splice(0)) qc.clear();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ServiceCatalog runtime facts", () => {
  it("restores filters but never bulk targets after visiting a service", async () => {
    serve([service("routing"), service("transit", { isBuiltIn: false })]);
    const client = createTestQueryClient();
    caches.push(client);
    const view = (show: boolean, scope = "services") => (
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={en}>
          <AdminJobEffectsProvider>
            <CatalogFilterProvider key={scope}>
              {show ? <ServiceCatalog /> : <div>Detail</div>}
            </CatalogFilterProvider>
          </AdminJobEffectsProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));
    expect(await screen.findByText("Community")).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Search services" }), {
      target: { value: "routing" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Select routing" }));
    rerender(view(false));
    rerender(view(true));
    expect(await screen.findByRole("checkbox", { name: "Select routing" })).not.toBeChecked();
    expect(screen.queryByRole("link", { name: "Service transit" })).toBeNull();
    rerender(view(true, "new-session"));
    expect(await screen.findByRole("link", { name: "Service transit" })).toBeVisible();
  });

  it("keeps the selection while clearing an empty filtered view", async () => {
    serve([service("routing"), service("transit")]);
    mount();
    await screen.findByRole("link", { name: "Service routing" });
    expect(screen.getByRole("table", { name: "Services" })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Origin" })).toBeVisible();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select routing" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Search services" }), {
      target: { value: "nonexistent" },
    });
    expect(screen.getByText("No services match the current filters.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByRole("checkbox", { name: "Select routing" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select transit" })).not.toBeChecked();
  });

  it("shows a drift chip unless the container is current, and a restart count above zero", async () => {
    serve([
      service("image", { drift: "image", restartCount: 3 }),
      service("definition", { drift: "definition" }),
      service("missing", { status: "not-running", drift: "missing", restartCount: null }),
      service("current", { drift: "current", restartCount: 0 }),
      service("unknown", { drift: null, restartCount: null, status: "unverified" }),
    ]);
    mount();
    await screen.findByRole("link", { name: "Service image" });
    expect(screen.getByPlaceholderText("Name, ID or capability")).toBeVisible();

    expect(row("Service image").getByText("Image changed")).toBeVisible();
    expect(row("Service image").getByText("3 restarts")).toBeVisible();
    expect(row("Service definition").getByText("Configuration changed")).toBeVisible();
    expect(row("Service missing").getByText("No container")).toBeVisible();
    expect(row("Service unknown").getByText("Unverified")).toBeVisible();

    for (const name of ["Service current", "Service unknown"]) {
      expect(row(name).queryByText(/changed|No container/)).toBeNull();
      expect(row(name).queryByText(/restart/)).toBeNull();
    }
    expect(row("Service definition").queryByText(/restart/)).toBeNull();
    expect(row("Service missing").queryByText(/restart/)).toBeNull();
  });

  it("explains a drift chip to screen readers as well as in its tooltip", async () => {
    serve([service("image", { drift: "image" })]);
    mount();
    await screen.findByRole("link", { name: "Service image" });
    const chip = row("Service image").getByText("Image changed").closest(".MuiChip-root");
    expect(chip).toHaveTextContent(/another image than the current configuration names/);
    expect(chip).toHaveTextContent("Open the service and apply changes.");
    expect(chip).not.toHaveAttribute("aria-label");
  });

  it("refreshes the list every 30 seconds while the page is visible, and says when it was updated", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const requests = serve([service("demo")]);
    mount();
    await screen.findByRole("link", { name: "Service demo" });
    expect(requests).toHaveLength(1);
    expect(screen.getByText(/^Updated .+\. The list refreshes every 30 seconds/)).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(requests).toHaveLength(2);

    focusManager.setFocused(false);
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(requests).toHaveLength(2);
  });
});
