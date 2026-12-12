import { SERVICE_ACTIONS } from "@openmapx/core/ops";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, fireEvent, render, screen, waitFor } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const availableActions = Object.fromEntries(
  SERVICE_ACTIONS.map((action) => [
    action,
    { available: true, execution: "direct", reason: null, workflow: null },
  ]),
);
const acquisition = { state: "available", reason: null };
let runtime: Record<string, unknown> = {};

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));

vi.mock("@/hooks/useServices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useServices")>()),
  useServiceDetail: (serviceId: string) => ({
    data: {
      acquisition,
      manifest: {
        id: serviceId,
        name: serviceId === "dawarich-app" ? "Dawarich" : "Redis",
        version: "1.0.0",
        quality: "community",
        container: { image: "example.invalid/image", tag: "1.0.0" },
      },
      directory: "/services/example",
      isBuiltIn: false,
      actions: availableActions,
      enabled: true,
      status: "not-running",
      health: "unknown",
      restartCount: null,
      startedAt: null,
      drift: null,
      ...runtime,
    },
    isLoading: false,
    isError: false,
  }),
  useServiceAction: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useServiceConfig: () => ({ data: undefined }),
  useServiceConfigSave: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => vi.fn() }));
vi.mock("./ManagedDawarichSetup", () => ({
  ManagedDawarichSetup: () => <section>Managed Dawarich provisioning</section>,
}));
vi.mock("./ServiceCredentials", () => ({ ServiceCredentials: () => null }));
vi.mock("./ServiceLogsDrawer", () => ({
  ServiceLogsDrawer: () => null,
  ServiceLogsPanel: () => <div>Inline service logs</div>,
}));

describe("ServiceDetail managed Dawarich setup", () => {
  it("shows the provisioning card only on the Dawarich app service", async () => {
    const { ServiceDetail } = await import("./ServiceDetail");
    const markup = (id: string) =>
      renderToStaticMarkup(
        <QueryClientProvider client={createTestQueryClient()}>
          <ServiceDetail id={id} />
        </QueryClientProvider>,
      );

    expect(markup("dawarich-app")).toContain("Managed Dawarich provisioning");

    expect(markup("dawarich-redis")).not.toContain("Managed Dawarich provisioning");
  });
});

describe("ServiceDetail runtime facts", () => {
  const caches: ReturnType<typeof createTestQueryClient>[] = [];
  let statsAnswers: (Response | Promise<Response>)[] = [];
  let statsRequests = 0;

  beforeEach(() => {
    runtime = {
      status: "running",
      health: "healthy",
      restartCount: 2,
      startedAt: "2026-11-25T08:00:00.000Z",
      drift: "current",
    };
    statsAnswers = [];
    statsRequests = 0;
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/admin/services/redis/stats") {
        statsRequests++;
        return (
          await (statsAnswers.shift() ?? Response.json({ error: "No fixture" }, { status: 500 }))
        ).clone();
      }
      return Response.json({ error: "No fixture" }, { status: 404 });
    });
  });
  afterEach(() => {
    cleanup();
    for (const qc of caches.splice(0)) qc.clear();
    vi.unstubAllGlobals();
    runtime = {};
  });

  async function mount(id = "redis") {
    const { ServiceDetail } = await import("./ServiceDetail");
    const qc = createTestQueryClient();
    caches.push(qc);
    render(
      <QueryClientProvider client={qc}>
        <ServiceDetail id={id} />
      </QueryClientProvider>,
    );
  }
  const stats = (overrides: Record<string, unknown> = {}) =>
    Response.json({
      cpuPercent: 12.5,
      memoryBytes: 536_870_912,
      memoryLimitBytes: 2_147_483_648,
      at: new Date().toISOString(),
      ...overrides,
    });

  it("links back to the catalog and keeps Updates specific to control-plane services", async () => {
    await mount("api");
    expect(screen.getByRole("link", { name: "Back to services" })).toHaveAttribute(
      "href",
      "/admin/system/services",
    );
    expect(screen.getByRole("link", { name: "Updates" })).toHaveAttribute(
      "href",
      "/admin/system/updates",
    );
    cleanup();
    await mount();
    expect(screen.queryByRole("link", { name: "Updates" })).toBeNull();
  });

  it("fetches statistics when the Overview opens and again on Refresh", async () => {
    statsAnswers = [stats(), stats({ cpuPercent: 40, memoryLimitBytes: null })];
    await mount();

    expect(await screen.findByText("12.5%")).toBeVisible();
    expect(screen.getByText("512.0 MB of 2.0 GB (25%)")).toBeVisible();
    expect(
      screen.getByRole("progressbar", { name: "Memory use against the limit" }),
    ).toHaveAttribute("aria-valuenow", "25");
    expect(
      screen.getByText(/^Measured .+\. OpenMapX keeps a reading for up to 30 seconds/),
    ).toBeVisible();
    expect(screen.getByText("2 since the container was created")).toBeVisible();
    expect(statsRequests).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Refresh statistics" }));
    expect(await screen.findByText("40%")).toBeVisible();
    expect(screen.getByText("512.0 MB, no limit")).toBeVisible();
    expect(statsRequests).toBe(2);
  });

  it("says statistics are unavailable when the agent is busy or refuses the read", async () => {
    statsAnswers = [Response.json({ error: "Statistics are unavailable" }, { status: 503 })];
    await mount();
    expect(
      await screen.findByText(/Statistics are unavailable right now: the operations agent is busy/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh statistics" })).toBeEnabled();
  });

  it("says there is no reading when the agent has no entry for the container", async () => {
    runtime = { ...runtime, status: "restarting", health: "unknown", restartCount: 7 };
    statsAnswers = [Response.json({ error: "No statistics for this service" }, { status: 404 })];
    await mount();
    expect(await screen.findByText("No statistics for this container right now.")).toBeVisible();
    expect(screen.getByText("7 since the container was created")).toBeVisible();
  });

  it("does not ask for statistics while the service is not running", async () => {
    runtime = { status: "not-running", health: "unknown", restartCount: null, startedAt: null };
    await mount();
    expect(
      await screen.findByText("No statistics while the service is not running."),
    ).toBeVisible();
    expect(screen.getAllByText("Not recorded")).toHaveLength(2);
    await waitFor(() => expect(statsRequests).toBe(0));
  });

  it("shows drift and explains an unverified container", async () => {
    runtime = { ...runtime, status: "unverified", health: "unknown", drift: "definition" };
    statsAnswers = [stats()];
    await mount();
    expect(await screen.findByText("Configuration changed")).toBeVisible();
    expect(
      screen.getByText(
        "OpenMapX cannot verify that this container belongs to this installation. “Start” recreates it from the current configuration.",
      ),
    ).toBeVisible();
  });

  it.each([
    ["running", "image", "Apply changes"],
    ["exited", "definition", "Start"],
    ["restarting", "image", "Start"],
    ["paused", "definition", "Start"],
  ])("names the available recreate action for a %s container", async (status, drift, label) => {
    runtime = { ...runtime, status, drift };
    statsAnswers = [stats()];
    await mount();
    expect(screen.getByRole("button", { name: label })).toBeVisible();
    const chip = screen
      .getByText(/^(Image changed|Configuration changed)$/)
      .closest(".MuiChip-root");
    expect(chip).toHaveTextContent(`“${label}” recreates it`);
    const health = screen.getByText("Healthy");
    expect(chip?.compareDocumentPosition(health)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("keeps one live region across loading, readings and errors", async () => {
    const pending = Promise.withResolvers<Response>();
    statsAnswers = [
      pending.promise,
      Response.json({ error: "Statistics are unavailable" }, { status: 503 }),
      stats({ cpuPercent: 40 }),
    ];
    await mount();
    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveTextContent("Reading statistics…");
    pending.resolve(stats());
    expect(await screen.findByText("12.5%")).toBeVisible();
    expect(screen.getByRole("status")).toBe(region);
    // The reading's age re-words on every tick, so it stays out of the announcements.
    expect(region).not.toHaveTextContent(/Measured/);
    expect(screen.getByText(/^Measured /)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Refresh statistics" }));
    await screen.findByText(/Statistics are unavailable right now/);
    expect(screen.getByRole("status")).toBe(region);
    fireEvent.click(screen.getByRole("button", { name: "Refresh statistics" }));
    expect(await screen.findByText("40%")).toBeVisible();
    expect(screen.getByRole("status")).toBe(region);
  });
});

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
