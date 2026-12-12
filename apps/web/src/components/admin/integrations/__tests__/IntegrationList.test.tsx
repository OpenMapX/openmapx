// @vitest-environment jsdom

import type { AdminSafeModeState } from "@openmapx/core/api-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryWrapper, render, screen, userEvent } from "@/test";
import type { IntegrationSummary } from "../IntegrationList";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://test.local" }),
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { IntegrationList } from "../IntegrationList";

function makeIntegrations(count: number): IntegrationSummary[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `provider-${String(i).padStart(3, "0")}`,
    name: `Provider ${String(i).padStart(3, "0")}`,
    domains: ["geocoding"],
    quality: "built-in" as const,
    isBuiltIn: true,
    loadState: "loaded" as const,
    loadError: null,
    requires: [],
    enabled: i % 2 === 0,
    status: i % 2 === 0 ? ("healthy" as const) : ("disabled" as const),
    loadErrorPhase: null,
    configured: true,
    hasHealthCheck: false,
    health: null,
    dependencies: [],
    infrastructure: null,
  }));
}

afterEach(() => {
  fetchMock.mockReset();
});

describe("IntegrationList pagination", () => {
  beforeEach(() => {
    fetchMock.mockImplementation((input: unknown) => {
      if (input === "http://test.local/api/admin/safe-mode")
        return Response.json({ active: false, reason: null, integrationId: null });
      expect(input).toBe("http://test.local/api/admin/integrations");
      return Response.json(makeIntegrations(60));
    });
  });

  it("renders at most rowsPerPage rows for an oversized dataset", async () => {
    render(<IntegrationList />, { wrapper: createQueryWrapper() });

    await screen.findByText("Provider 000");
    const names = screen.getAllByText(/^Provider \d{3}$/);
    expect(names.length).toBe(25); // default rowsPerPage
    await screen.findByText(/of 60/);
  });

  it("names the catalog, filters and each provider switch even without visible column labels", async () => {
    render(<IntegrationList />, { wrapper: createQueryWrapper() });
    await screen.findByRole("table", { name: "Integrations" });
    expect(screen.getByRole("textbox", { name: "Search integrations" })).toBeVisible();
    for (const name of ["Domains", "Status", "Origin"]) {
      expect(screen.getByRole("combobox", { name })).toBeVisible();
    }
    expect(screen.getByRole("switch", { name: "Provider 000" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Provider 001" })).not.toBeChecked();
  });

  it("resets to the first page when a filter changes", async () => {
    const user = userEvent.setup();
    render(<IntegrationList />, { wrapper: createQueryWrapper() });

    await screen.findByText("Provider 000");

    // Advance to page 2.
    const nextButton = await screen.findByRole("button", { name: /next page/i });
    await user.click(nextButton);
    await screen.findByText("Provider 025");
    expect(screen.queryByText("Provider 000")).toBeNull();

    // Typing in search filters AND resets to page 1: the matching subset starts
    // from the first page again.
    const searchBox = screen.getByPlaceholderText("Name, ID or domain");
    await user.type(searchBox, "provider-0");

    // After the filter, page must be back to 0, so the first matching row is
    // visible and the pager reports page 1 of the filtered set.
    await screen.findByText("Provider 000");
  });
});

describe("IntegrationList load state", () => {
  it("derives origin from installation even when manifest quality defaults to built-in", async () => {
    serveList(makeIntegrations(1).map((row) => ({ ...row, isBuiltIn: false })));
    render(<IntegrationList />, { wrapper: createQueryWrapper() });
    expect(await screen.findByText("Community")).toBeVisible();
  });

  it("marks an integration whose code failed to load", async () => {
    const [loaded, failed] = makeIntegrations(2);
    fetchMock.mockImplementation(() =>
      Response.json([
        loaded,
        {
          ...failed,
          enabled: false,
          status: "failed",
          loadState: "failed",
          loadError: "bad setup",
          loadErrorPhase: "setup",
        },
      ]),
    );
    const user = userEvent.setup();
    render(<IntegrationList />, { wrapper: createQueryWrapper() });

    const chips = await screen.findAllByText("Failed to load");
    expect(chips).toHaveLength(1);
    await user.hover(chips[0] as HTMLElement);
    expect(
      await screen.findByText(
        "This integration was left out because its code failed to load: bad setup",
      ),
    ).toBeTruthy();
  });

  // The host switches an integration whose load failed off at run time, so the
  // API sends `enabled: false` with it; the operator's switch is still on.
  it("counts, filters and switches an integration that failed to load by its status", async () => {
    const [loaded, failed] = makeIntegrations(2);
    fetchMock.mockImplementation(() =>
      Response.json([
        loaded,
        {
          ...failed,
          name: "Acme transit",
          enabled: false,
          status: "failed",
          loadState: "failed",
          loadError: "SyntaxError",
          loadErrorPhase: "import",
        },
      ]),
    );
    const user = userEvent.setup();
    render(<IntegrationList />, { wrapper: createQueryWrapper() });

    await screen.findByText("Acme transit");
    expect(screen.getByRole("img", { name: "Failed to load" })).toBeInTheDocument();
    expect(screen.getAllByRole("img", { name: "Healthy" })).toHaveLength(1);
    expect(screen.getByText("1 unhealthy")).toBeInTheDocument();
    expect(screen.getByText("2 enabled")).toBeInTheDocument();
    expect(screen.getByText("0 disabled")).toBeInTheDocument();
    const switches = screen.getAllByRole("switch");
    expect(switches.map((control) => (control as HTMLInputElement).checked)).toEqual([true, true]);

    await user.click(screen.getByText("All statuses"));
    await user.click(await screen.findByRole("option", { name: "Unhealthy" }));
    expect(await screen.findByText("Acme transit")).toBeInTheDocument();
    expect(screen.queryByText("Provider 000")).toBeNull();
  });

  function serveList(
    integrations: IntegrationSummary[],
    safeMode: AdminSafeModeState = inactiveSafeMode,
  ) {
    fetchMock.mockImplementation((input: unknown) =>
      input === "http://test.local/api/admin/safe-mode"
        ? Response.json(safeMode)
        : Response.json(integrations),
    );
  }

  it("matches the localized domain shown on the row as well as its raw identifier", async () => {
    const [first, second] = makeIntegrations(2);
    serveList([
      first as IntegrationSummary,
      { ...(second as IntegrationSummary), domains: ["street-level-imagery"] },
    ]);
    const user = userEvent.setup();
    render(<IntegrationList />, { wrapper: createQueryWrapper() });
    await screen.findByText("Provider 001");
    await user.click(screen.getByRole("combobox", { name: "Domains" }));
    await user.click(await screen.findByRole("option", { name: "Street-level imagery" }));
    expect(screen.queryByText("Provider 000")).toBeNull();
    expect(screen.getByText("No health check")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    const search = screen.getByRole("textbox", { name: "Search integrations" });
    for (const query of ["street-level imagery", "street-level-imagery"]) {
      await user.clear(search);
      await user.type(search, query);
      expect(screen.queryByText("Provider 000")).toBeNull();
      expect(screen.getByText("Provider 001")).toBeVisible();
    }
  });

  it("derives origin from installation even when manifest quality defaults to built-in", async () => {
    serveList(makeIntegrations(1).map((row) => ({ ...row, isBuiltIn: false })));
    render(<IntegrationList />, { wrapper: createQueryWrapper() });
    expect(await screen.findByText("Community")).toBeVisible();
  });

  it("marks an integration this release cannot run as incompatible, not failed", async () => {
    const [loaded, old] = makeIntegrations(2);
    serveList([
      loaded as IntegrationSummary,
      {
        ...(old as IntegrationSummary),
        name: "Old extension",
        isBuiltIn: false,
        quality: "community",
        enabled: false,
        status: "incompatible",
        loadState: "incompatible",
        loadError: "requires platform 2.0, this is 1.0",
        loadErrorPhase: "import",
      },
    ]);
    const user = userEvent.setup();
    render(<IntegrationList />, { wrapper: createQueryWrapper() });

    const chip = await screen.findByText("Not compatible");
    expect(screen.queryByText("Failed to load")).toBeNull();
    expect(screen.getByRole("img", { name: "Not compatible with this release" })).toBeTruthy();
    expect(screen.queryByText(/unhealthy/)).toBeNull();
    expect(screen.getByText("2 enabled")).toBeInTheDocument();
    await user.hover(chip);
    expect(
      await screen.findByText(
        "This release of OpenMapX cannot run it: requires platform 2.0, this is 1.0",
      ),
    ).toBeTruthy();

    await user.click(screen.getByText("All statuses"));
    await user.click(await screen.findByRole("option", { name: "Unhealthy" }));
    expect(await screen.findByText("No integrations match your filters")).toBeTruthy();
  });

  it("shows the safe mode notice and marks installed integrations it holds back", async () => {
    const [loaded, held] = makeIntegrations(2);
    serveList(
      [
        loaded as IntegrationSummary,
        {
          ...(held as IntegrationSummary),
          name: "Held extension",
          isBuiltIn: false,
          quality: "community",
          enabled: false,
          status: "safe-mode",
          loadState: "safe-mode",
        },
      ],
      { active: true, reason: "operator", integrationId: null },
    );
    render(<IntegrationList />, { wrapper: createQueryWrapper() });

    expect(await screen.findByRole("region", { name: "Safe mode is on" })).toBeInTheDocument();
    expect(await screen.findByText("Safe mode")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Not loaded: safe mode" })).toBeTruthy();
    expect(screen.getByText("2 enabled")).toBeInTheDocument();
    expect(screen.queryByText(/unhealthy/)).toBeNull();
    const switches = screen.getAllByRole("switch") as HTMLInputElement[];
    expect(switches.map((control) => [control.checked, control.disabled])).toEqual([
      [true, false],
      [true, false],
    ]);
  });

  it("derives origin from installation even when manifest quality defaults to built-in", async () => {
    serveList(makeIntegrations(1).map((row) => ({ ...row, isBuiltIn: false })));
    render(<IntegrationList />, { wrapper: createQueryWrapper() });
    expect(await screen.findByText("Community")).toBeVisible();
  });

  it("marks an integration whose extension is disabled and offers no switch that would not help", async () => {
    const [loaded, off] = makeIntegrations(2);
    serveList([
      loaded as IntegrationSummary,
      {
        ...(off as IntegrationSummary),
        name: "Disabled extension",
        isBuiltIn: false,
        quality: "community",
        enabled: false,
        status: "disabled",
        loadState: "disabled",
      },
    ]);
    render(<IntegrationList />, { wrapper: createQueryWrapper() });

    expect(await screen.findByText("Extension disabled")).toBeInTheDocument();
    expect(screen.getByText("1 disabled")).toBeInTheDocument();
    const switches = screen.getAllByRole("switch") as HTMLInputElement[];
    expect(switches.map((control) => [control.checked, control.disabled])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(screen.queryByRole("region", { name: "Safe mode is on" })).toBeNull();
  });
});

const inactiveSafeMode: AdminSafeModeState = { active: false, reason: null, integrationId: null };
