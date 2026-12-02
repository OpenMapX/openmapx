import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importInstalledModule } from "@/extension-runtime/importInstalledModule";
import { MapControlButton } from "@/integration-api/components/MapControlButton";
import { MapControlHost } from "./MapControlHost";

vi.mock("@/extension-runtime/importInstalledModule");
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => ({ apiUrl: "https://api.example.test" }),
  useEnv: () => ({ apiUrl: "https://api.example.test" }),
}));

const importMock = vi.mocked(importInstalledModule);

function installed(id: string, options: { files?: boolean; enabled?: boolean } = {}) {
  const { files = true, enabled = true } = options;
  return {
    id,
    name: id,
    domains: ["map-overlay"],
    isBuiltIn: false,
    enabled,
    frontend: { mapControl: true },
    ...(files
      ? { files: { digest: "c".repeat(64), webEntry: "dist/web/index.mjs", messageLocales: [] } }
      : {}),
  } satisfies IntegrationMetadata;
}

function controlModule(id: string) {
  return {
    default: {
      mapControl: () => (
        <MapControlButton label={`${id} control`} onClick={() => {}}>
          <span>i</span>
        </MapControlButton>
      ),
    },
  };
}

function renderHost(integrations: IntegrationMetadata[]) {
  return render(
    <IntegrationRegistryContext.Provider value={new IntegrationRegistry(integrations)}>
      <MapControlHost />
    </IntegrationRegistryContext.Provider>,
  );
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  importMock.mockReset();
});

describe("MapControlHost", () => {
  it("renders one button per enabled integration that declares a map control, in registry order", async () => {
    importMock.mockImplementation(async (url: string) => {
      const id = /integration-files\/([^/]+)\//.exec(url)?.[1] ?? "";
      return controlModule(id);
    });
    const { container } = renderHost([
      installed("order-b"),
      installed("order-off", { enabled: false }),
      installed("order-a"),
    ]);
    await waitFor(() => expect(screen.getAllByRole("button")).toHaveLength(2));
    expect(
      screen.getAllByRole("button").map((button) => button.getAttribute("aria-label")),
    ).toEqual(["order-b control", "order-a control"]);
    // The stack measures its direct children, so the host must add none of its own.
    expect(container.children).toHaveLength(2);
  });

  it("renders no control for an integration that lost its overlay id", async () => {
    importMock.mockImplementation(async (url: string) => {
      const id = /integration-files\/([^/]+)\//.exec(url)?.[1] ?? "";
      return controlModule(id);
    });
    const claim = (id: string): IntegrationMetadata => ({
      ...installed(id),
      frontend: { mapControl: true, overlay: { id: "shared-overlay" } },
    });
    renderHost([claim("claim-first"), claim("claim-second")]);
    expect(await screen.findByRole("button", { name: "claim-first control" })).toBeInTheDocument();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(importMock.mock.calls.some(([url]) => url.includes("/claim-second/"))).toBe(false);
  });

  it("renders none for an installed integration without a web entry", () => {
    const { container } = renderHost([installed("no-entry", { files: false })]);
    expect(container).toBeEmptyDOMElement();
    expect(importMock).not.toHaveBeenCalled();
  });

  it("renders nothing when no integration declares a map control", () => {
    const { container } = renderHost([
      { id: "plain", name: "plain", domains: [], isBuiltIn: true, enabled: true },
    ]);
    expect(container).toBeEmptyDOMElement();
  });

  it("a control that throws leaves the others in place", async () => {
    importMock.mockImplementation(async (url: string) =>
      url.includes("/fail-bad/")
        ? {
            default: {
              mapControl: () => {
                throw new Error("render");
              },
            },
          }
        : controlModule("fail-good"),
    );
    renderHost([installed("fail-bad"), installed("fail-good")]);
    expect(await screen.findByRole("button", { name: "fail-good control" })).toBeInTheDocument();
    await waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("fail-bad mapControl failed"),
        expect.anything(),
      ),
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("has the structure and name of the stack's own buttons", () => {
    const onClick = vi.fn();
    render(
      <MapControlButton label="Report" onClick={onClick}>
        <span>i</span>
      </MapControlButton>,
    );
    const button = screen.getByRole("button", { name: "Report" });
    expect(button).toBeInTheDocument();
    expect(button).toHaveClass("MuiIconButton-root", "MuiIconButton-sizeSmall");
    expect(getComputedStyle(button).width).toBe("36px");
    expect(getComputedStyle(button).height).toBe("36px");
    const paper = button.parentElement as HTMLElement;
    expect(paper).toHaveClass("MuiPaper-root", "MuiPaper-elevation2");
    expect(getComputedStyle(paper).borderRadius).toBe("12px");
    expect(getComputedStyle(paper).overflow).toBe("hidden");
    expect(button).toHaveTextContent("i");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
