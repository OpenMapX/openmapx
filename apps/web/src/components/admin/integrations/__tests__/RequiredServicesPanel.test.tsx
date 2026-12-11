import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createTestQueryClient, render, screen } from "@/test";
import { RequiredServicesPanel } from "../RequiredServicesPanel";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://admin.test" }),
}));
// Both engines enabled: a capability binding would be ambiguous.
vi.mock("@/hooks/useServices", () => ({
  useServicesList: () => ({
    data: {
      services: [
        { id: "overpass", name: "Overpass", status: "running", provides: ["osm-query"] },
        { id: "regol-server", name: "regol", status: "running", provides: ["osm-query"] },
      ],
    },
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows the platform's engine order for osm-query instead of a binding picker", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      bindings: [],
      revision: "a".repeat(64),
      desiredRevision: "a".repeat(64),
      runtime: {
        generationId: "11111111-1111-4111-8111-111111111111",
        bindings: { "osm-query": null },
        configRevision: "a".repeat(64),
      },
      lastApplication: null,
    }),
  );
  const client = createTestQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RequiredServicesPanel
        integrationId="poi-overpass"
        requires={[{ capability: "osm-query", optional: true }]}
      />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText(
      "OpenMapX uses every enabled OSM query engine in the platform's order, set in Settings → Map → OSM queries. Without an engine, features that allow external queries use the configured Overpass URL or, by default, the public Overpass API. Harbour facilities require a self-hosted engine.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open OSM query settings" })).toHaveAttribute(
    "href",
    "/admin/settings/map?field=osmQuery.primaryEngine",
  );
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.queryByText(/unresolved/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Apply saved binding" })).not.toBeInTheDocument();
  client.clear();
});
