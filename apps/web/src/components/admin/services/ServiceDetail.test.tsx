import { QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen } from "@/test";

vi.mock(
  "next/navigation",
  async () => (await import("@/test/adminNavigation")).adminNavigationMock,
);
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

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
  useServiceConfig: () => ({ data: undefined }),
}));
vi.mock("../shared/AdminToast", () => ({ useAdminToast: () => vi.fn() }));
vi.mock("./ServiceCredentials", () => ({ ServiceCredentials: () => null }));

describe("ServiceDetail managed Dawarich setup", () => {
  it("shows host setup instructions only on the Dawarich app service", async () => {
    const { ServiceDetail } = await import("./ServiceDetail");
    const markup = (id: string) =>
      renderToStaticMarkup(
        <QueryClientProvider client={createTestQueryClient()}>
          <ServiceDetail id={id} />
        </QueryClientProvider>,
      );

    expect(markup("dawarich-app")).toContain(
      "openmapx services update dawarich-app dawarich-sidekiq",
    );

    expect(markup("dawarich-redis")).not.toContain(
      "openmapx services update dawarich-app dawarich-sidekiq",
    );
  });
});

describe("ServiceDetail runtime facts", () => {
  const caches: ReturnType<typeof createTestQueryClient>[] = [];

  beforeEach(() => {
    runtime = {
      status: "running",
      health: "healthy",
      restartCount: 2,
      startedAt: "2026-11-25T08:00:00.000Z",
      drift: "current",
    };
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

  it("shows drift and explains an unverified container", async () => {
    runtime = { ...runtime, status: "unverified", health: "unknown", drift: "definition" };
    await mount();
    expect(await screen.findByText("Configuration changed")).toBeVisible();
    expect(
      screen.getByText(
        "OpenMapX cannot verify that this container belongs to this installation. Run “openmapx services start redis” on the host to recreate it from the current configuration.",
      ),
    ).toBeVisible();
  });

  it.each([
    ["running", "image"],
    ["exited", "definition"],
  ])("names the host command that recreates a %s container", async (status, drift) => {
    runtime = { ...runtime, status, drift };
    await mount();
    expect(screen.queryByRole("button", { name: /Apply changes|Start/ })).toBeNull();
    const chip = screen
      .getByText(/^(Image changed|Configuration changed)$/)
      .closest(".MuiChip-root");
    expect(chip).toHaveTextContent("Run “openmapx services start redis” on the host");
    const health = screen.getByText("Healthy");
    expect(health.compareDocumentPosition(chip as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("points operators to the host without fetching logs or statistics", async () => {
    await mount();
    expect(screen.queryByRole("tab", { name: "Logs" })).toBeNull();
    expect(screen.getByText("openmapx services logs redis")).toBeVisible();
  });
});
