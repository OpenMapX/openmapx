import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, StrictMode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { SlotName } from "./slotContext";

vi.mock("./importInstalledModule");
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => ({ apiUrl: "" }),
  useEnv: () => ({ apiUrl: "" }),
}));

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);

const acme: IntegrationMetadata = {
  id: "acme",
  name: "Acme",
  domains: ["map-overlay"],
  isBuiltIn: false,
  enabled: true,
  frontend: { mapLayer: true, mapControl: true },
  files: { digest: D1, webEntry: "dist/web/index.mjs", messageLocales: [] },
};

// The click owner registry, the module cache and the failure record live for
// the page, so every test gets fresh copies.
let scope: typeof import("./mapClickModeScope");
let ownership: typeof import("@/integration-api/map/mapClickOwnership");
let IntegrationSlot: typeof import("./IntegrationSlot").IntegrationSlot;
let IntegrationRegistry: typeof import("@openmapx/integration-framework").IntegrationRegistry;
let IntegrationRegistryContext: typeof import("@openmapx/integration-framework/react").IntegrationRegistryContext;
let importMock: Mock<(url: string) => Promise<unknown>>;

function clickEvent() {
  return { originalEvent: new MouseEvent("click") };
}

const owner = () => ownership.getMapClickOwner(clickEvent());

/** A component that registers a click mode and, as authors may, never removes it. */
function forgetfulPicker(name: string) {
  return () => {
    useEffect(() => {
      scope.registerInstalledMapClickMode(`ext:acme:${name}`, {
        isActive: () => true,
        onPick: () => {},
      });
    }, []);
    return <span>{name}</span>;
  };
}

function slots(
  integration: IntegrationMetadata | null,
  names: SlotName[] = ["mapLayer"],
): ReactElement {
  return (
    <IntegrationRegistryContext.Provider
      value={new IntegrationRegistry(integration ? [integration] : [])}
    >
      {integration &&
        names.map((name) => (
          <IntegrationSlot
            key={name}
            integration={integration}
            slot={name}
            loadBuiltIn={() => new Promise(() => {})}
          />
        ))}
    </IntegrationRegistryContext.Provider>
  );
}

beforeEach(async () => {
  vi.resetModules();
  scope = await import("./mapClickModeScope");
  ownership = await import("@/integration-api/map/mapClickOwnership");
  ({ IntegrationSlot } = await import("./IntegrationSlot"));
  ({ IntegrationRegistry } = await import("@openmapx/integration-framework"));
  ({ IntegrationRegistryContext } = await import("@openmapx/integration-framework/react"));
  importMock = vi.mocked((await import("./importInstalledModule")).importInstalledModule);
  importMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("click modes of installed integrations", () => {
  it("returns clicks to the map when the slot unmounts, though its remover was never called", async () => {
    importMock.mockResolvedValue({ default: { mapLayer: forgetfulPicker("pick") } });
    const view = render(slots(acme));
    await screen.findByText("pick");
    expect(owner()).toBe("mode:ext:acme:pick");
    view.unmount();
    expect(owner()).toBeNull();
  });

  it("returns clicks to the map when the integration is disabled", async () => {
    importMock.mockResolvedValue({ default: { mapLayer: forgetfulPicker("pick") } });
    const view = render(slots(acme));
    await screen.findByText("pick");
    view.rerender(slots(null));
    expect(owner()).toBeNull();
  });

  it("returns clicks to the map when a slot of the integration crashes", async () => {
    importMock.mockResolvedValue({
      default: {
        mapLayer: () => {
          const [broken, setBroken] = useState(false);
          useEffect(() => {
            scope.registerInstalledMapClickMode("ext:acme:pick", {
              isActive: () => true,
              onPick: () => {},
            });
          }, []);
          if (broken) throw new Error("crashed");
          return (
            <button type="button" onClick={() => setBroken(true)}>
              break
            </button>
          );
        },
      },
    });
    render(slots(acme));
    await userEvent.click(await screen.findByText("break"));
    await waitFor(() => expect(screen.queryByText("break")).toBeNull());
    expect(owner()).toBeNull();
  });

  it("keeps the mode while another slot of the integration stays mounted", async () => {
    importMock.mockResolvedValue({
      default: { mapLayer: forgetfulPicker("pick"), mapControl: () => <span>control</span> },
    });
    const view = render(slots(acme, ["mapLayer", "mapControl"]));
    await screen.findByText("pick");
    await screen.findByText("control");
    view.rerender(slots(acme, ["mapControl"]));
    expect(owner()).toBe("mode:ext:acme:pick");
    view.rerender(slots(acme, []));
    expect(owner()).toBeNull();
  });

  it("drops the old code's mode and keeps the new code's on an update", async () => {
    importMock.mockImplementation(async (url: string) => ({
      default: { mapLayer: forgetfulPicker(url.includes(D2) ? "v2" : "v1") },
    }));
    const view = render(slots(acme));
    await screen.findByText("v1");
    expect(owner()).toBe("mode:ext:acme:v1");
    const updated = {
      ...acme,
      files: { digest: D2, webEntry: acme.files?.webEntry, messageLocales: [] },
    };
    view.rerender(slots(updated));
    await screen.findByText("v2");
    expect(owner()).toBe("mode:ext:acme:v2");
    act(() => view.unmount());
    expect(owner()).toBeNull();
  });

  it("removes a mode through its own remover", () => {
    const release = scope.holdIntegrationMapClickModes("acme");
    const remove = scope.registerInstalledMapClickMode("ext:acme:pick", {
      isActive: () => true,
      onPick: () => {},
    });
    expect(owner()).toBe("mode:ext:acme:pick");
    remove();
    expect(owner()).toBeNull();
    release();
  });

  it("refuses a mode while no slot of its integration is mounted", async () => {
    const mode = { isActive: () => true, onPick: () => {} };
    expect(() => scope.registerInstalledMapClickMode("ext:acme:pick", mode)).toThrow(
      'click mode "ext:acme:pick" registered while no slot of acme is mounted',
    );
    importMock.mockResolvedValue({ default: { mapLayer: () => <span>mounted</span> } });
    const view = render(slots(acme));
    await screen.findByText("mounted");
    view.unmount();
    // A callback that settles after the slot went has no owner left to remove it.
    expect(() => scope.registerInstalledMapClickMode("ext:acme:late", mode)).toThrow(
      "no slot of acme is mounted",
    );
    expect(owner()).toBeNull();
  });

  it("refuses a mode under the prefix of another integration that has no mounted slot", async () => {
    let caught: unknown;
    importMock.mockResolvedValue({
      default: {
        mapLayer: () => {
          useEffect(() => {
            try {
              scope.registerInstalledMapClickMode("ext:rival:pick", {
                isActive: () => true,
                onPick: () => {},
              });
            } catch (error) {
              caught = error;
            }
          }, []);
          return <span>borrower</span>;
        },
      },
    });
    render(slots(acme));
    await screen.findByText("borrower");
    expect(String(caught)).toContain("no slot of rival is mounted");
    expect(owner()).toBeNull();
  });

  it("accepts a mode from a slot whose code was already loaded and mounts at once", async () => {
    importMock.mockResolvedValue({ default: { mapLayer: forgetfulPicker("pick") } });
    const first = render(slots(acme));
    await screen.findByText("pick");
    first.unmount();
    expect(owner()).toBeNull();
    // The module is cached now, so the component and its effect run in the
    // same commit as the slot that holds the integration's modes.
    render(slots(acme));
    expect(screen.getByText("pick")).toBeInTheDocument();
    expect(owner()).toBe("mode:ext:acme:pick");
  });

  describe("a component whose code was already loaded", () => {
    function LayoutPicker() {
      useLayoutEffect(
        () =>
          scope.registerInstalledMapClickMode("ext:acme:pick", {
            isActive: () => true,
            onPick: () => {},
          }),
        [],
      );
      return <span>pick</span>;
    }

    function RenderPicker() {
      const registered = useRef(false);
      if (!registered.current) {
        registered.current = true;
        scope.registerInstalledMapClickMode("ext:acme:pick", {
          isActive: () => true,
          onPick: () => {},
        });
      }
      return <span>pick</span>;
    }

    const wrappers: [string, (element: ReactElement) => ReactElement][] = [
      ["", (element) => element],
      [" in StrictMode", (element) => <StrictMode>{element}</StrictMode>],
    ];

    for (const [label, wrap] of wrappers) {
      for (const [kind, component] of [
        ["a layout effect", LayoutPicker],
        ["render", RenderPicker],
      ] as const) {
        it(`keeps a mode registered from ${kind} when the slot mounts again${label}`, async () => {
          importMock.mockResolvedValue({ default: { mapLayer: component } });
          const first = render(wrap(slots(acme)));
          await screen.findByText("pick");
          expect(owner()).toBe("mode:ext:acme:pick");
          first.unmount();
          expect(owner()).toBeNull();

          const second = render(wrap(slots(acme)));
          expect(screen.getByText("pick")).toBeInTheDocument();
          expect(owner()).toBe("mode:ext:acme:pick");
          expect(console.error).not.toHaveBeenCalled();
          second.unmount();
          expect(owner()).toBeNull();

          render(wrap(slots(acme)));
          expect(screen.getByText("pick")).toBeInTheDocument();
          expect(owner()).toBe("mode:ext:acme:pick");
          expect(console.error).not.toHaveBeenCalled();
        });
      }
    }
  });

  describe("order between integrations", () => {
    const beta: IntegrationMetadata = { ...acme, id: "beta", name: "Beta" };

    function picker(id: string) {
      return () => {
        useEffect(
          () =>
            scope.registerInstalledMapClickMode(`ext:${id}:pick`, {
              isActive: () => true,
              onPick: () => {},
            }),
          [],
        );
        return <span>{`${id} ready`}</span>;
      };
    }

    async function loadInOrder(registry: IntegrationMetadata[], loadOrder: string[]) {
      const pending = new Map<string, (module: unknown) => void>();
      importMock.mockImplementation(
        (url: string) =>
          new Promise((resolve) => {
            const id = url.includes("/beta/") ? "beta" : "acme";
            pending.set(id, resolve);
          }),
      );
      render(
        <IntegrationRegistryContext.Provider value={new IntegrationRegistry(registry)}>
          {registry.map((integration) => (
            <IntegrationSlot
              key={integration.id}
              integration={integration}
              slot="mapLayer"
              loadBuiltIn={() => new Promise(() => {})}
            />
          ))}
        </IntegrationRegistryContext.Provider>,
      );
      await waitFor(() => expect(pending.size).toBe(2));
      for (const id of loadOrder) {
        act(() => pending.get(id)?.({ default: { mapLayer: picker(id) } }));
        await screen.findByText(`${id} ready`);
      }
    }

    it("follows the registry when the later integration's code loads first", async () => {
      await loadInOrder([acme, beta], ["beta", "acme"]);
      expect(owner()).toBe("mode:ext:acme:pick");
    });

    it("follows the registry when the earlier integration's code loads first", async () => {
      await loadInOrder([beta, acme], ["acme", "beta"]);
      expect(owner()).toBe("mode:ext:beta:pick");
    });

    it("asks one integration's modes in the order it registered them", () => {
      const release = scope.holdIntegrationMapClickModes("acme");
      scope.registerInstalledMapClickMode("ext:acme:second", {
        isActive: () => true,
        onPick: () => {},
      });
      scope.registerInstalledMapClickMode("ext:acme:first", {
        isActive: () => true,
        onPick: () => {},
      });
      expect(owner()).toBe("mode:ext:acme:second");
      release();
    });
  });

  it("refuses an id without the integration's map id prefix", () => {
    expect(() =>
      scope.registerInstalledMapClickMode("pick", { isActive: () => true, onPick: () => {} }),
    ).toThrow('click mode "pick" must start with "ext:<integration id>:"');
    expect(owner()).toBeNull();
  });
});
