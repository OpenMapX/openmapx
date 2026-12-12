import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { act, render, screen, waitFor } from "@testing-library/react";
import type * as maplibregl from "maplibre-gl";
import {
  type ComponentType,
  forwardRef,
  lazy,
  memo,
  Profiler,
  type ReactElement,
  StrictMode,
  useState,
} from "react";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { CHANNEL_GLOBAL } from "@/lib/mobile/mobileShellEnvironment";
import { createFakeMap } from "@/test/fakeMap";
import type * as SlotModule from "./IntegrationSlot";
import type { SlotName } from "./slotContext";

vi.mock("./importInstalledModule");
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => ({ apiUrl: "https://api.example.test" }),
  useEnv: () => ({ apiUrl: "https://api.example.test" }),
}));

const fake = createFakeMap({ styleLoaded: true });
const mapRef = { current: fake.map };
vi.mock("@/integration-api/map/MapContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/integration-api/map/MapContext")>()),
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0 }),
}));

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);

const installed: IntegrationMetadata = {
  id: "acme",
  name: "Acme",
  domains: ["map-overlay"],
  isBuiltIn: false,
  enabled: true,
  frontend: { mapLayer: true },
  files: { digest: D1, webEntry: "dist/web/index.mjs", messageLocales: [] },
};

type BuiltInLoader = () => Promise<{ default: ComponentType }>;

// The module cache, the lazy components and the failure record live for the
// page, so every test gets a fresh copy of the runtime modules.
let IntegrationSlot: typeof SlotModule.IntegrationSlot;
let hasSlotCode: typeof SlotModule.hasSlotCode;
let hasSlotFailed: (key: string) => boolean;
let useIntegrationSlot: typeof import("./slotContext").useIntegrationSlot;
let IntegrationRegistry: typeof import("@openmapx/integration-framework").IntegrationRegistry;
let IntegrationRegistryContext: typeof import("@openmapx/integration-framework/react").IntegrationRegistryContext;
let importMock: Mock<(url: string) => Promise<unknown>>;

const noBuiltIn: BuiltInLoader = () => Promise.reject(new Error("no built-in module"));

function slot(
  integration: IntegrationMetadata,
  slotName: SlotName = "mapLayer",
  loadBuiltIn: BuiltInLoader = noBuiltIn,
  options: { registryDigest?: string } = {},
): ReactElement {
  const known =
    options.registryDigest && integration.files
      ? { ...integration, files: { ...integration.files, digest: options.registryDigest } }
      : integration;
  return (
    <IntegrationRegistryContext.Provider value={new IntegrationRegistry([known])}>
      <IntegrationSlot integration={integration} slot={slotName} loadBuiltIn={loadBuiltIn} />
    </IntegrationRegistryContext.Provider>
  );
}

function renderSlot(...args: Parameters<typeof slot>) {
  return render(slot(...args));
}

/** Lets pending imports settle and React render what they resolved to. */
async function settle(): Promise<void> {
  const until = Date.now() + 100;
  await waitFor(() => {
    if (Date.now() < until) throw new Error("still settling");
  });
}

/** The slot's own log lines, without React's report of the caught error. */
function integrationErrors(): unknown[][] {
  return vi
    .mocked(console.error)
    .mock.calls.filter(([first]) => typeof first === "string" && first.startsWith("[integration]"));
}

beforeEach(async () => {
  vi.resetModules();
  ({ IntegrationSlot, hasSlotCode } = await import("./IntegrationSlot"));
  ({ hasSlotFailed } = await import("./slotFailures"));
  ({ useIntegrationSlot } = await import("./slotContext"));
  ({ IntegrationRegistry } = await import("@openmapx/integration-framework"));
  ({ IntegrationRegistryContext } = await import("@openmapx/integration-framework/react"));
  importMock = vi.mocked((await import("./importInstalledModule")).importInstalledModule);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>)[CHANNEL_GLOBAL];
});

describe("IntegrationSlot", () => {
  it("renders an installed component with its slot context", async () => {
    importMock.mockResolvedValue({
      default: { mapLayer: () => <span>{useIntegrationSlot().integrationId}</span> },
    });
    renderSlot(installed, "mapLayer");
    expect(await screen.findByText("acme")).toBeInTheDocument();
    expect(importMock).toHaveBeenCalledWith(
      `https://api.example.test/api/integration-files/acme/${D1}/dist/web/index.mjs`,
    );
  });

  it("renders installed components wrapped in memo, forwardRef and lazy", async () => {
    importMock.mockResolvedValue({
      default: {
        mapLayer: memo(() => <span>memo layer</span>),
        mapControl: forwardRef<HTMLSpanElement>((_props, ref) => <span ref={ref}>forwarded</span>),
        legend: lazy(async () => ({ default: () => <span>lazy legend</span> })),
      },
    });
    render(
      <>
        {slot(installed, "mapLayer")}
        {slot(installed, "mapControl")}
        {slot(installed, "legend")}
      </>,
    );
    expect(await screen.findByText("memo layer")).toBeInTheDocument();
    expect(await screen.findByText("forwarded")).toBeInTheDocument();
    expect(await screen.findByText("lazy legend")).toBeInTheDocument();
  });

  it("renders a built-in through the host loader", async () => {
    const loadBuiltIn = vi.fn(async () => ({ default: () => <span>built-in</span> }));
    renderSlot({ ...installed, isBuiltIn: true, files: undefined }, "mapLayer", loadBuiltIn);
    expect(await screen.findByText("built-in")).toBeInTheDocument();
    expect(importMock).not.toHaveBeenCalled();
  });

  it("mounts a built-in whose code was already loaded in the slot's first commit", async () => {
    const loadBuiltIn = vi.fn(async () => ({ default: () => <span>built-in</span> }));
    const builtIn = { ...installed, isBuiltIn: true, files: undefined };
    const first = renderSlot(builtIn, "mapLayer", loadBuiltIn);
    expect(await screen.findByText("built-in")).toBeInTheDocument();
    first.unmount();

    // Each entry is one commit of the slot's subtree, with whether the content
    // was in the document when React committed it.
    const commits: boolean[] = [];
    render(
      <Profiler id="slot" onRender={() => commits.push(screen.queryByText("built-in") !== null)}>
        {slot(builtIn, "mapLayer", loadBuiltIn)}
      </Profiler>,
    );
    expect(commits).toEqual([true]);
    expect(loadBuiltIn).toHaveBeenCalledTimes(1);
  });

  it("renders a built-in that has files but no web entry through the host loader", async () => {
    const Layer = () => <span>files base {useIntegrationSlot().filesBase ?? "none"}</span>;
    const loadBuiltIn = vi.fn(async () => ({ default: Layer }));
    renderSlot(
      { ...installed, isBuiltIn: true, files: { digest: D1, messageLocales: ["en"] } },
      "mapLayer",
      loadBuiltIn,
    );
    expect(
      await screen.findByText(
        `files base https://api.example.test/api/integration-files/acme/${D1}`,
      ),
    ).toBeInTheDocument();
    expect(loadBuiltIn).toHaveBeenCalledTimes(1);
    expect(importMock).not.toHaveBeenCalled();
  });

  it("mounts nothing for an installed integration without web code", () => {
    expect(hasSlotCode({ ...installed, files: undefined })).toBe(false);
    expect(hasSlotCode({ ...installed, files: { digest: D1, messageLocales: ["en"] } })).toBe(
      false,
    );
    expect(hasSlotCode(installed)).toBe(true);
    expect(hasSlotCode({ ...installed, isBuiltIn: true, files: undefined })).toBe(true);
  });

  it("a failing import leaves the other slots mounted", async () => {
    importMock.mockImplementation(async (url: string) =>
      url.includes("/bad/")
        ? Promise.reject(new Error("boom"))
        : { default: { mapLayer: () => <span>good</span> } },
    );
    render(
      <>
        {slot({ ...installed, id: "bad" })}
        {slot({ ...installed, id: "good" })}
      </>,
    );
    expect(await screen.findByText("good")).toBeInTheDocument();
    await waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("bad mapLayer failed"),
        expect.anything(),
      ),
    );
    expect(hasSlotFailed(`bad@${D1}:mapLayer`)).toBe(true);
    expect(hasSlotFailed(`good@${D1}:mapLayer`)).toBe(false);
  });

  it("a component that throws while rendering is removed for the session", async () => {
    importMock.mockResolvedValue({
      default: {
        mapLayer: () => {
          throw new Error("render");
        },
      },
    });
    const { unmount } = renderSlot(installed, "mapLayer");
    await waitFor(() => expect(hasSlotFailed(`acme@${D1}:mapLayer`)).toBe(true));
    unmount();
    // A fresh mount, as when a legend is reopened, has a new boundary of its own.
    const { container } = renderSlot(installed, "mapLayer");
    await settle();
    expect(container).toBeEmptyDOMElement();
    expect(integrationErrors()).toHaveLength(1);
  });

  it("does not record a throw from a superseded digest's code", async () => {
    importMock.mockResolvedValue({
      default: {
        mapLayer: () => {
          throw new Error("render");
        },
      },
    });
    const superseded = () => slot(installed, "mapLayer", undefined, { registryDigest: D2 });
    const { container, rerender } = render(superseded());
    await waitFor(() => expect(importMock).toHaveBeenCalled());
    await settle();
    // Render the settled lazy component again, so its component runs and throws.
    rerender(superseded());
    await settle();
    expect(container).toBeEmptyDOMElement();
    expect(hasSlotFailed(`acme@${D1}:mapLayer`)).toBe(false);
    expect(integrationErrors()).toHaveLength(0);
  });

  it("ignores a module whose slot export is not a component", async () => {
    importMock.mockResolvedValue({ default: { mapLayer: "nope" } });
    const { container } = renderSlot(installed, "mapLayer");
    await waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("acme mapLayer failed"),
        expect.objectContaining({ message: "acme: no mapLayer component" }),
      ),
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("remounts when the files digest changes", async () => {
    importMock.mockImplementation(async (url: string) => ({
      default: { mapLayer: () => <span>{url.includes(D2) ? "v2" : "v1"}</span> },
    }));
    const { rerender } = renderSlot(installed, "mapLayer");
    await screen.findByText("v1");
    rerender(slot({ ...installed, files: { ...installed.files, digest: D2, messageLocales: [] } }));
    expect(await screen.findByText("v2")).toBeInTheDocument();
    expect(screen.queryByText("v1")).toBeNull();
  });

  it("a 404 for a superseded digest is not a failure", async () => {
    // The registry already holds D2 while the slot still renders D1 and its import rejects.
    importMock.mockRejectedValue(new Error("404"));
    const superseded = () => slot(installed, "mapLayer", undefined, { registryDigest: D2 });
    const { container, rerender } = render(superseded());
    await waitFor(() => expect(importMock).toHaveBeenCalled());
    await settle();
    // Render the settled lazy component again, so a rejection it kept would throw now.
    rerender(superseded());
    await settle();
    expect(container).toBeEmptyDOMElement();
    expect(hasSlotFailed(`acme@${D1}:mapLayer`)).toBe(false);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("loads installed UI inside the installed shell as in a browser", async () => {
    (globalThis as Record<string, unknown>)[CHANNEL_GLOBAL] = { nonce: "abc123" };
    importMock.mockResolvedValue({ default: { mapLayer: () => <span>in-shell</span> } });
    renderSlot(installed, "mapLayer");
    expect(await screen.findByText("in-shell")).toBeInTheDocument();
  });

  it("keeps a built-in that throws inside its own boundary", async () => {
    const loadBuiltIn = vi.fn(async () => ({
      default: () => {
        throw new Error("built-in render");
      },
    }));
    const builtIn = { ...installed, id: "native", isBuiltIn: true, files: undefined };
    render(
      <>
        {slot(builtIn, "mapLayer", loadBuiltIn)}
        <span>sibling</span>
      </>,
    );
    await waitFor(() => expect(hasSlotFailed("native@built-in:mapLayer")).toBe(true));
    expect(screen.getByText("sibling")).toBeInTheDocument();
  });

  it("calls onFailed once when it removes a failed slot", async () => {
    importMock.mockRejectedValue(new Error("boom"));
    const onFailed = vi.fn();
    render(
      <IntegrationRegistryContext.Provider value={new IntegrationRegistry([installed])}>
        <IntegrationSlot
          integration={installed}
          slot="panel"
          loadBuiltIn={noBuiltIn}
          onFailed={onFailed}
        />
      </IntegrationRegistryContext.Provider>,
    );
    await waitFor(() => expect(onFailed).toHaveBeenCalledTimes(1));
    await settle();
    expect(onFailed).toHaveBeenCalledTimes(1);
  });
});

describe("map layer groups of installed slots", () => {
  const ICON = "ext:acme:icon";

  afterEach(() => {
    fake.state.images.clear();
  });

  /** A bundle's map layer that draws one icon through the SDK's layer group. */
  async function iconLayer(
    load:
      | ((map: { addImage(id: string, image: unknown): void }) => void)
      | NonNullable<MapLayerGroup["images"]>[string],
  ) {
    const { useMapLayerGroup } = await import("./webSdkHooks");
    return () => {
      const group: MapLayerGroup = {
        sources: {},
        layers: [],
        images: { [ICON]: load as NonNullable<MapLayerGroup["images"]>[string] },
      };
      useMapLayerGroup(group);
      return <span>icon layer</span>;
    };
  }

  it("removes the group's images when the slot unmounts", async () => {
    const load = vi.fn((map: { addImage(id: string, image: unknown): void }) =>
      map.addImage(ICON, {}),
    );
    importMock.mockResolvedValue({ default: { mapLayer: await iconLayer(load) } });
    const view = renderSlot(installed, "mapLayer");
    await screen.findByText("icon layer");
    expect(load).toHaveBeenCalledTimes(1);
    expect(fake.state.images.has(ICON)).toBe(true);
    view.unmount();
    expect(fake.state.images.has(ICON)).toBe(false);
  });

  /**
   * A bundle's map layer split into two groups that share the icon; `b` can
   * be hidden through the returned setter.
   */
  async function sharedIconLayers(load: NonNullable<MapLayerGroup["images"]>[string]) {
    const { useMapLayerGroup } = await import("./webSdkHooks");
    const Sub = ({ name }: { name: string }) => {
      useMapLayerGroup({
        sources: { [`ext:acme:${name}`]: { type: "geojson", data: EMPTY_COLLECTION } },
        layers: [
          {
            id: `ext:acme:${name}`,
            type: "symbol",
            source: `ext:acme:${name}`,
            slot: "overlay-points",
            layout: { "icon-image": ICON },
          },
        ],
        images: { [ICON]: load },
      });
      return <span>{`group ${name}`}</span>;
    };
    const control: { showB?: (show: boolean) => void } = {};
    const Layer = () => {
      const [showB, setShowB] = useState(true);
      control.showB = setShowB;
      return (
        <>
          <Sub name="a" />
          {showB && <Sub name="b" />}
        </>
      );
    };
    return { Layer, control };
  }

  const EMPTY_COLLECTION = { type: "FeatureCollection" as const, features: [] };

  it("keeps an image another group of the integration still draws", async () => {
    const load = vi.fn((map: maplibregl.Map) => map.addImage(ICON, {} as ImageData));
    const { Layer, control } = await sharedIconLayers(load);
    importMock.mockResolvedValue({ default: { mapLayer: Layer } });
    const view = renderSlot(installed, "mapLayer");
    await screen.findByText("group b");
    expect(fake.state.images.has(ICON)).toBe(true);

    act(() => control.showB?.(false));
    expect(screen.queryByText("group b")).toBeNull();
    expect(fake.state.images.has(ICON)).toBe(true);
    expect(fake.map.getLayer("ext:acme:a")).toBeDefined();

    view.unmount();
    expect(fake.state.images.has(ICON)).toBe(false);
  });

  it("adds the images the remaining groups need again after a style change", async () => {
    const load = vi.fn((map: maplibregl.Map) => map.addImage(ICON, {} as ImageData));
    const { Layer, control } = await sharedIconLayers(load);
    importMock.mockResolvedValue({ default: { mapLayer: Layer } });
    renderSlot(installed, "mapLayer");
    await screen.findByText("group b");
    act(() => control.showB?.(false));

    act(() => fake.map.setStyle(null));
    expect(fake.state.images.has(ICON)).toBe(true);
    expect(fake.map.getLayer("ext:acme:a")).toBeDefined();
  });

  it("keeps the image of a group that StrictMode mounts twice", async () => {
    const load = vi.fn((map: maplibregl.Map) => map.addImage(ICON, {} as ImageData));
    importMock.mockResolvedValue({ default: { mapLayer: await iconLayer(load) } });
    const view = render(<StrictMode>{slot(installed, "mapLayer")}</StrictMode>);
    await screen.findByText("icon layer");
    expect(fake.state.images.has(ICON)).toBe(true);
    view.unmount();
    expect(fake.state.images.has(ICON)).toBe(false);
  });

  it("ignores an image a loader adds after its group is gone", async () => {
    let finish: (() => void) | undefined;
    const load = vi.fn((map: maplibregl.Map) => {
      finish = () => map.addImage(ICON, {} as ImageData);
    });
    importMock.mockResolvedValue({ default: { mapLayer: await iconLayer(load) } });
    const view = renderSlot(installed, "mapLayer");
    await screen.findByText("icon layer");
    expect(load).toHaveBeenCalledTimes(1);
    view.unmount();
    finish?.();
    expect(fake.state.images.has(ICON)).toBe(false);
  });

  it("releases changed and hidden images and ignores earlier loads of a reused id", async () => {
    const { useMapLayerGroup } = await import("./webSdkHooks");
    const finishes: Array<() => void> = [];
    let change: (id: string | null) => void = () => {};
    const Layer = () => {
      const [id, setId] = useState<string | null>(ICON);
      change = setId;
      useMapLayerGroup(
        id
          ? {
              sources: {},
              layers: [],
              images: {
                [id]: (map) => {
                  finishes.push(() => map.addImage(id, {} as ImageData));
                },
              },
            }
          : null,
      );
      return <span>changing icon</span>;
    };
    importMock.mockResolvedValue({ default: { mapLayer: Layer } });
    const view = renderSlot(installed, "mapLayer");
    await screen.findByText("changing icon");
    act(() => change(null));
    act(() => change(ICON));
    expect(finishes).toHaveLength(2);
    finishes[0]?.();
    expect.soft(fake.state.images.has(ICON)).toBe(false);
    finishes[1]?.();
    expect(fake.state.images.has(ICON)).toBe(true);
    const next = "ext:acme:other";
    act(() => change(next));
    expect.soft(fake.state.images.has(ICON)).toBe(false);
    finishes[2]?.();
    expect(fake.state.images.has(next)).toBe(true);
    act(() => change(null));
    expect.soft(fake.state.images.has(next)).toBe(false);
    view.unmount();
  });

  it("runs the updated bundle's loader for the same image id", async () => {
    const loadV1 = vi.fn((map: { addImage(id: string, image: unknown): void }) =>
      map.addImage(ICON, {}),
    );
    const loadV2 = vi.fn((map: { addImage(id: string, image: unknown): void }) =>
      map.addImage(ICON, {}),
    );
    const v1 = await iconLayer(loadV1);
    const v2 = await iconLayer(loadV2);
    importMock.mockImplementation(async (url: string) => ({
      default: { mapLayer: url.includes(D2) ? v2 : v1 },
    }));
    const { rerender } = renderSlot(installed, "mapLayer");
    await screen.findByText("icon layer");
    expect(loadV1).toHaveBeenCalledTimes(1);
    rerender(slot({ ...installed, files: { ...installed.files, digest: D2, messageLocales: [] } }));
    await waitFor(() => expect(loadV2).toHaveBeenCalledTimes(1));
    expect(fake.state.images.has(ICON)).toBe(true);
  });

  it("replaces the old bundle's layers and sources with the new bundle's on an update", async () => {
    const { useMapLayerGroup } = await import("./webSdkHooks");
    const EMPTY = { type: "FeatureCollection" as const, features: [] };
    const drawing = (version: string, color: string, extra: boolean) => () => {
      useMapLayerGroup({
        sources: {
          "ext:acme:points": { type: "geojson", data: EMPTY },
          ...(extra ? { "ext:acme:old-only": { type: "geojson", data: EMPTY } } : {}),
        },
        layers: [
          {
            id: "ext:acme:dots",
            type: "circle",
            source: "ext:acme:points",
            slot: "overlay-points",
            paint: { "circle-color": color },
          },
          ...(extra
            ? [
                {
                  id: "ext:acme:old-only",
                  type: "circle" as const,
                  source: "ext:acme:old-only",
                  slot: "overlay-points" as const,
                },
              ]
            : []),
        ],
      });
      return <span>{version}</span>;
    };
    // MapLibre refuses an id that is already on the map.
    const { addLayer, addSource } = fake.map;
    vi.spyOn(fake.map, "addLayer").mockImplementation((layer, before) => {
      if (fake.state.layers.has(layer.id)) throw new Error(`duplicate layer ${layer.id}`);
      return addLayer.call(fake.map, layer, before);
    });
    vi.spyOn(fake.map, "addSource").mockImplementation((id, source) => {
      if (fake.state.sources.has(id)) throw new Error(`duplicate source ${id}`);
      return addSource.call(fake.map, id, source);
    });
    importMock.mockImplementation(async (url: string) => ({
      default: {
        mapLayer: url.includes(D2) ? drawing("v2", "#00f", false) : drawing("v1", "#f00", true),
      },
    }));

    const { rerender, unmount } = renderSlot(installed, "mapLayer");
    await screen.findByText("v1");
    expect([...fake.state.layers.keys()]).toEqual(["ext:acme:dots", "ext:acme:old-only"]);
    expect(fake.state.paint.get("ext:acme:dots")).toEqual({ "circle-color": "#f00" });

    rerender(slot({ ...installed, files: { ...installed.files, digest: D2, messageLocales: [] } }));
    await screen.findByText("v2");
    expect([...fake.state.layers.keys()]).toEqual(["ext:acme:dots"]);
    expect([...fake.state.sources.keys()]).toEqual(["ext:acme:points"]);
    expect(fake.state.paint.get("ext:acme:dots")).toEqual({ "circle-color": "#00f" });
    expect(integrationErrors()).toEqual([]);

    unmount();
    expect(fake.state.layers.size).toBe(0);
    expect(fake.state.sources.size).toBe(0);
  });
});
