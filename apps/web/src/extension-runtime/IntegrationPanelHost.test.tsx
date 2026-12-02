import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import type { PanelProps } from "@openmapx/web-sdk";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentType, type ReactElement, type ReactNode, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { DetentConfig } from "@/components/panels/sheet/detents";

const isMobileRef = { current: false };
const sheetProps: { current: { detents?: DetentConfig; ariaLabel?: string } | null } = {
  current: null,
};

vi.mock("./importInstalledModule");
vi.mock("@mui/material/useMediaQuery", () => ({ default: () => isMobileRef.current }));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => ({ apiUrl: "" }),
  useEnv: () => ({ apiUrl: "" }),
}));
vi.mock("@/components/panels/panel-map", () => ({
  SIDEBAR_PANELS: { place: { component: () => <div>Docked place content</div> } },
  DETAIL_PANELS: {},
}));
vi.mock("@/components/panels/sheet/MobileBottomSheet", () => ({
  MobileBottomSheet: ({
    children,
    detents,
    ariaLabel,
  }: {
    children: ReactNode;
    detents: DetentConfig;
    ariaLabel: string;
  }) => {
    sheetProps.current = { detents, ariaLabel };
    return <div>{children}</div>;
  },
}));

const D1 = "1".repeat(64);

function withPanel(
  id: string,
  panel: NonNullable<IntegrationMetadata["frontend"]>["panel"] = {},
): IntegrationMetadata {
  return {
    id,
    name: id === "acme" ? "Acme" : id,
    domains: ["map-overlay"],
    isBuiltIn: false,
    enabled: true,
    frontend: { panel, mapLayer: true },
    files: { digest: D1, webEntry: "dist/web/index.mjs", messageLocales: [] },
  };
}

// The module cache, the failure record and the panel params live for the page,
// so every test gets fresh copies of the runtime and the stores.
let core: typeof import("@openmapx/core");
let panels: typeof import("./integrationPanels");
let failures: typeof import("./slotFailures");
let PanelHost: typeof import("@/components/panels/PanelHost").PanelHost;
let IntegrationSlot: typeof import("./IntegrationSlot").IntegrationSlot;
let IntegrationRegistry: typeof import("@openmapx/integration-framework").IntegrationRegistry;
let IntegrationRegistryContext: typeof import("@openmapx/integration-framework/react").IntegrationRegistryContext;
let backNavigation: typeof import("@/lib/backNavigation");
let settleHistory: typeof import("@/test/history").settleHistory;
let importMock: Mock<(url: string) => Promise<unknown>>;

function mockModule(slots: Record<string, ComponentType<never>>): void {
  importMock.mockResolvedValue({ default: slots });
}

function withRegistry(integrations: IntegrationMetadata[], children: ReactNode): ReactElement {
  return (
    <IntegrationRegistryContext.Provider value={new IntegrationRegistry(integrations)}>
      {children}
    </IntegrationRegistryContext.Provider>
  );
}

function renderPanelHost(integrations: IntegrationMetadata[]) {
  return render(withRegistry(integrations, <PanelHost />));
}

const sidebar = () => core.useSidebarStore.getState();

beforeEach(async () => {
  vi.resetModules();
  core = await import("@openmapx/core");
  panels = await import("./integrationPanels");
  failures = await import("./slotFailures");
  // Imported after the reset, so both watch the history module the host uses.
  backNavigation = await import("@/lib/backNavigation");
  ({ settleHistory } = await import("@/test/history"));
  window.history.replaceState(null, "", "/");
  backNavigation.resetBackNavigationForTests();
  ({ PanelHost } = await import("@/components/panels/PanelHost"));
  ({ IntegrationSlot } = await import("./IntegrationSlot"));
  ({ IntegrationRegistry } = await import("@openmapx/integration-framework"));
  ({ IntegrationRegistryContext } = await import("@openmapx/integration-framework/react"));
  importMock = vi.mocked((await import("./importInstalledModule")).importInstalledModule);
  importMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  // Each test's history module keeps listening after the module reset. Leave
  // it on a plain entry, so a later test's Back does not look to it like the
  // step over a leftover entry of its own.
  if (!backNavigation.isBackNavigationIdle()) await settleHistory();
  window.history.replaceState(null, "", "/");
  backNavigation.resetBackNavigationForTests();
  vi.restoreAllMocks();
  isMobileRef.current = false;
  sheetProps.current = null;
});

describe("integration panels", () => {
  it("opens as a sidebar panel and passes params and close", async () => {
    mockModule({
      panel: ({ params, close }: PanelProps) => (
        <button type="button" onClick={close}>
          {String((params as { name: string }).name)}
        </button>
      ),
    });
    renderPanelHost([withPanel("acme")]);
    act(() => panels.openIntegrationPanel("acme", { name: "Station 4" }));
    expect(sidebar().activeSidebarId).toBe("integration:acme");
    await userEvent.click(await screen.findByText("Station 4"));
    expect(sidebar().activeSidebarId).toBeNull();
    expect(panels.readIntegrationPanelParams("acme")).toBeUndefined();
  });

  it("updates the open panel in place when opened again with new params", async () => {
    let mounts = 0;
    mockModule({
      panel: ({ params }: PanelProps) => {
        useEffect(() => {
          mounts += 1;
        }, []);
        return <span>{String((params as { name: string }).name)}</span>;
      },
    });
    renderPanelHost([withPanel("acme")]);
    act(() => panels.openIntegrationPanel("acme", { name: "Station 4" }));
    expect(await screen.findByText("Station 4")).toBeInTheDocument();
    act(() => panels.openIntegrationPanel("acme", { name: "Station 5" }));
    expect(await screen.findByText("Station 5")).toBeInTheDocument();
    expect(mounts).toBe(1);
  });

  it("does not mount the panel component while closed", () => {
    renderPanelHost([withPanel("acme")]);
    expect(importMock).not.toHaveBeenCalled();
  });

  it("clears the params when another sidebar replaces the panel", () => {
    act(() => panels.openIntegrationPanel("acme", { name: "x" }));
    act(() => sidebar().openSidebar(core.PANEL.PLACE));
    expect(panels.readIntegrationPanelParams("acme")).toBeUndefined();
  });

  it("closes a panel whose integration is gone", async () => {
    sidebar().openSidebar("integration:gone");
    renderPanelHost([]);
    await waitFor(() => expect(sidebar().activeSidebarId).toBeNull());
  });

  it("closes a panel whose integration declares none", async () => {
    sidebar().openSidebar("integration:acme");
    renderPanelHost([{ ...withPanel("acme"), frontend: { mapLayer: true } }]);
    await waitFor(() => expect(sidebar().activeSidebarId).toBeNull());
  });

  it("closes the panel of an integration that lost its overlay id", async () => {
    mockModule({ panel: () => <span>panel body</span> });
    const owner: IntegrationMetadata = {
      id: "rival",
      name: "Rival",
      domains: ["map-overlay"],
      isBuiltIn: true,
      enabled: true,
      frontend: { overlay: { id: "shared" } },
    };
    const loser = { ...withPanel("acme"), frontend: { panel: {}, overlay: { id: "shared" } } };
    sidebar().openSidebar("integration:acme");
    renderPanelHost([loser, owner]);
    await waitFor(() => expect(sidebar().activeSidebarId).toBeNull());
    expect(screen.queryByText("panel body")).not.toBeInTheDocument();
    expect(importMock).not.toHaveBeenCalled();
  });

  it("uses the place detents and the integration name on a phone", async () => {
    isMobileRef.current = true;
    mockModule({ panel: () => <span>panel body</span> });
    const { PLACE_DETENTS } = await import("@/components/panels/sheet/detents");
    renderPanelHost([withPanel("acme", { detents: "place" })]);
    act(() => panels.openIntegrationPanel("acme"));
    expect(await screen.findByText("panel body")).toBeInTheDocument();
    expect(sheetProps.current).toEqual({ detents: PLACE_DETENTS, ariaLabel: "Acme" });
  });

  it("uses the list detents by default", async () => {
    isMobileRef.current = true;
    mockModule({ panel: () => <span>panel body</span> });
    const { LIST_DETENTS } = await import("@/components/panels/sheet/detents");
    renderPanelHost([withPanel("acme")]);
    act(() => panels.openIntegrationPanel("acme"));
    expect(await screen.findByText("panel body")).toBeInTheDocument();
    expect(sheetProps.current?.detents).toBe(LIST_DETENTS);
  });

  it("closes the sidebar when the panel component throws", async () => {
    mockModule({
      panel: () => {
        throw new Error("panel crashed");
      },
    });
    renderPanelHost([withPanel("acme")]);
    act(() => panels.openIntegrationPanel("acme", { name: "x" }));
    await waitFor(() => expect(sidebar().activeSidebarId).toBeNull());
    expect(failures.hasSlotFailed(failures.slotKey("acme", D1, "panel"))).toBe(true);
  });

  it("does not open a panel that failed earlier in the session", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    failures.recordSlotFailure(failures.slotKey("acme", D1, "panel"));
    const opened = vi.fn();
    mockModule({
      mapLayer: () => {
        const panel = panels.usePanel();
        useEffect(() => {
          panel.open({ name: "x" });
          panel.open({ name: "y" });
          opened();
        }, [panel]);
        return null;
      },
    });
    const acme = withPanel("acme");
    render(
      withRegistry(
        [acme],
        <IntegrationSlot
          integration={acme}
          slot="mapLayer"
          loadBuiltIn={() => new Promise(() => {})}
        />,
      ),
    );
    await waitFor(() => expect(opened).toHaveBeenCalled());
    expect(sidebar().activeSidebarId).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("acme");
  });

  it("opens and reports the panel from another slot through usePanel", async () => {
    mockModule({
      mapLayer: () => {
        const panel = panels.usePanel();
        return (
          <button type="button" onClick={() => panel.open({ name: "From the map" })}>
            {panel.isOpen ? "open" : "closed"}
          </button>
        );
      },
      panel: ({ params }: PanelProps) => <span>{String((params as { name: string }).name)}</span>,
    });
    const acme = withPanel("acme");
    render(
      withRegistry(
        [acme],
        <>
          <IntegrationSlot
            integration={acme}
            slot="mapLayer"
            loadBuiltIn={() => new Promise(() => {})}
          />
          <PanelHost />
        </>,
      ),
    );
    await userEvent.click(await screen.findByText("closed"));
    expect(await screen.findByText("From the map")).toBeInTheDocument();
    expect(screen.getByText("open")).toBeInTheDocument();
  });

  it("does nothing and warns once when an integration that declares no panel opens one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const opened = vi.fn();
    mockModule({
      mapLayer: () => {
        const panel = panels.usePanel();
        useEffect(() => {
          panel.open({ name: "x" });
          panel.open({ name: "y" });
          opened();
        }, [panel]);
        return null;
      },
    });
    const acme = { ...withPanel("acme"), frontend: { mapLayer: true } };
    act(() => sidebar().openSidebar(core.PANEL.PLACE));
    const slot = () => (
      <IntegrationSlot
        integration={acme}
        slot="mapLayer"
        loadBuiltIn={() => new Promise(() => {})}
      />
    );
    const view = render(withRegistry([acme], slot()));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    view.unmount();
    render(withRegistry([acme], slot()));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
    expect(sidebar().activeSidebarId).toBe(core.PANEL.PLACE);
    expect(panels.readIntegrationPanelParams("acme")).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("acme");
  });

  it("opens nothing while navigating, reports it closed and warns once per integration", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const control = (label: string) => () => {
      const panel = panels.usePanel();
      return (
        <button type="button" onClick={() => panel.open({ name: `${label} body` })}>
          {`${label} ${panel.isOpen ? "open" : "closed"}`}
        </button>
      );
    };
    const panel = ({ params }: PanelProps) => (
      <span>{String((params as { name: string }).name)}</span>
    );
    importMock.mockImplementation(async (url: string) => ({
      default: { mapLayer: control(url.includes("/acme/") ? "acme" : "other"), panel },
    }));
    const acme = withPanel("acme");
    const other = withPanel("other");
    render(
      withRegistry(
        [acme, other],
        <>
          <IntegrationSlot
            integration={acme}
            slot="mapLayer"
            loadBuiltIn={() => new Promise(() => {})}
          />
          <IntegrationSlot
            integration={other}
            slot="mapLayer"
            loadBuiltIn={() => new Promise(() => {})}
          />
          <PanelHost />
        </>,
      ),
    );
    await screen.findByText("acme closed");
    await screen.findByText("other closed");
    act(() => core.useNavigationStore.setState({ status: "navigating" }));

    await userEvent.click(screen.getByText("acme closed"));
    await userEvent.click(screen.getByText("acme closed"));
    await userEvent.click(screen.getByText("other closed"));
    expect(sidebar().activeSidebarId).toBeNull();
    expect(panels.readIntegrationPanelParams("acme")).toBeUndefined();
    expect(screen.getByText("acme closed")).toBeInTheDocument();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain("acme");
    expect(warn.mock.calls[1]?.[0]).toContain("other");

    // Nothing the visitor pressed while navigating pops up after arrival.
    act(() => core.useNavigationStore.setState({ status: "idle" }));
    expect(sidebar().activeSidebarId).toBeNull();
    expect(screen.queryByText("acme body")).not.toBeInTheDocument();
    expect(screen.getByText("acme closed")).toBeInTheDocument();
  });

  it("closes an open panel when navigation starts and leaves it closed afterwards", async () => {
    mockModule({
      mapLayer: () => {
        const panel = panels.usePanel();
        return <span>{panel.isOpen ? "reported open" : "reported closed"}</span>;
      },
      panel: () => <span>panel body</span>,
    });
    const acme = withPanel("acme");
    render(
      withRegistry(
        [acme],
        <>
          <IntegrationSlot
            integration={acme}
            slot="mapLayer"
            loadBuiltIn={() => new Promise(() => {})}
          />
          <PanelHost />
        </>,
      ),
    );
    act(() => panels.openIntegrationPanel("acme", { name: "x" }));
    expect(await screen.findByText("panel body")).toBeInTheDocument();
    expect(screen.getByText("reported open")).toBeInTheDocument();

    act(() => core.useNavigationStore.setState({ status: "navigating" }));
    expect(sidebar().activeSidebarId).toBeNull();
    expect(panels.readIntegrationPanelParams("acme")).toBeUndefined();
    expect(screen.getByText("reported closed")).toBeInTheDocument();

    act(() => core.useNavigationStore.setState({ status: "idle" }));
    expect(screen.queryByText("panel body")).not.toBeInTheDocument();
    expect(sidebar().activeSidebarId).toBeNull();
  });

  it("reports the panel closed while navigating even before the host closes it", async () => {
    mockModule({
      mapLayer: () => {
        const panel = panels.usePanel();
        return <span>{panel.isOpen ? "reported open" : "reported closed"}</span>;
      },
    });
    const acme = withPanel("acme");
    render(
      withRegistry(
        [acme],
        <IntegrationSlot
          integration={acme}
          slot="mapLayer"
          loadBuiltIn={() => new Promise(() => {})}
        />,
      ),
    );
    act(() => sidebar().openSidebar("integration:acme"));
    expect(await screen.findByText("reported open")).toBeInTheDocument();
    act(() => core.useNavigationStore.setState({ status: "navigating" }));
    expect(screen.getByText("reported closed")).toBeInTheDocument();
  });

  it("keeps a built-in sidebar for after navigation, as before", () => {
    renderPanelHost([withPanel("acme")]);
    act(() => sidebar().openSidebar(core.PANEL.PLACE));
    act(() => core.useNavigationStore.setState({ status: "navigating" }));
    expect(screen.queryByText("Docked place content")).not.toBeInTheDocument();
    act(() => core.useNavigationStore.setState({ status: "idle" }));
    expect(sidebar().activeSidebarId).toBe(core.PANEL.PLACE);
    expect(screen.getByText("Docked place content")).toBeInTheDocument();
  });

  it("closes the panel on Back with one history entry of its own", async () => {
    window.history.pushState(null, "", "/start");
    window.history.pushState(null, "", "/elsewhere");
    window.history.pushState(null, "", "/");
    backNavigation.resetBackNavigationForTests();
    mockModule({ panel: () => <span>panel body</span> });
    renderPanelHost([withPanel("acme")]);
    const before = window.history.length;
    act(() => panels.openIntegrationPanel("acme", { name: "x" }));
    expect(await screen.findByText("panel body")).toBeInTheDocument();
    await act(settleHistory);
    expect(window.history.length).toBe(before + 1);

    window.history.back();
    await act(settleHistory);
    expect(window.location.pathname).toBe("/");
    expect(sidebar().activeSidebarId).toBeNull();
    expect(panels.readIntegrationPanelParams("acme")).toBeUndefined();
  });

  it("leaves history alone when closed by its own button, and the next Back steps past it", async () => {
    window.history.pushState(null, "", "/elsewhere");
    window.history.pushState(null, "", "/");
    backNavigation.resetBackNavigationForTests();
    const { PanelHeader } = await import("./PanelHeader");
    mockModule({ panel: () => <PanelHeader title="Station 4" /> });
    renderPanelHost([withPanel("acme")]);
    act(() => panels.openIntegrationPanel("acme"));
    expect(await screen.findByRole("heading", { name: "Station 4" })).toBeInTheDocument();
    await act(settleHistory);
    const opened = window.history.length;

    await userEvent.click(screen.getByRole("button", { name: "common.close" }));
    await act(settleHistory);
    expect(sidebar().activeSidebarId).toBeNull();
    // No traversal of its own: one could cancel a page navigation in flight.
    expect(window.history.length).toBe(opened);
    expect(window.location.pathname).toBe("/");

    window.history.back();
    await act(settleHistory);
    expect(window.location.pathname).toBe("/elsewhere");
  });

  it("closes the panel from the header's close button", async () => {
    const { PanelHeader } = await import("./PanelHeader");
    mockModule({ panel: () => <PanelHeader title="Station 4" subtitle="Acme" /> });
    renderPanelHost([withPanel("acme")]);
    act(() => panels.openIntegrationPanel("acme"));
    expect(await screen.findByRole("heading", { name: "Station 4" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "common.close" }));
    expect(sidebar().activeSidebarId).toBeNull();
  });
});

describe("integration panel ids", () => {
  it("maps integration ids to panel ids and back", () => {
    expect(panels.integrationPanelId("acme")).toBe("integration:acme");
    expect(panels.integrationIdOfPanel("integration:acme")).toBe("acme");
    expect(panels.integrationIdOfPanel("integration:")).toBeNull();
    expect(panels.integrationIdOfPanel(core.PANEL.PLACE)).toBeNull();
  });
});
