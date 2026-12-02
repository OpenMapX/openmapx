import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useEffect, useState } from "react";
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
    const remove = scope.registerInstalledMapClickMode("ext:acme:pick", {
      isActive: () => true,
      onPick: () => {},
    });
    remove();
    expect(owner()).toBeNull();
  });

  it("refuses an id without the integration's map id prefix", () => {
    expect(() =>
      scope.registerInstalledMapClickMode("pick", { isActive: () => true, onPick: () => {} }),
    ).toThrow('click mode "pick" must start with "ext:<integration id>:"');
    expect(owner()).toBeNull();
  });
});
