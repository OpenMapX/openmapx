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
  ({ PanelHost } = await import("@/components/panels/PanelHost"));
  ({ IntegrationSlot } = await import("./IntegrationSlot"));
  ({ IntegrationRegistry } = await import("@openmapx/integration-framework"));
  ({ IntegrationRegistryContext } = await import("@openmapx/integration-framework/react"));
  importMock = vi.mocked((await import("./importInstalledModule")).importInstalledModule);
  importMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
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
