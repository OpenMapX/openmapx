import { afterEach, expect, it, vi } from "vitest";
import { cleanup, createQueryWrapper, render, screen } from "@/test";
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
  const revision = "a".repeat(64);
  vi.stubGlobal("fetch", async () =>
    Response.json({
      bindings: [],
      revision,
      desiredRevision: revision,
      runtime: null,
      lastApplication: null,
    }),
  );
  render(
    <RequiredServicesPanel
      integrationId="poi-overpass"
      requires={[{ capability: "osm-query", optional: true }]}
    />,
    { wrapper: createQueryWrapper() },
  );
  const link = await screen.findByRole("link", { name: "Open OSM query settings" });
  expect(link).toHaveAttribute("href", "/admin/settings/map?field=osmQuery.primaryEngine");
  expect(screen.getByText(/Public Overpass demo servers are disabled/i)).toBeVisible();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(screen.queryByText(/unresolved/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Apply saved binding" })).not.toBeInTheDocument();
});
