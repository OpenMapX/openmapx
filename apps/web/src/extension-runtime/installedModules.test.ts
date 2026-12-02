import { forwardRef, lazy, memo } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { importInstalledModule } from "./importInstalledModule";
import { loadInstalledModule, slotComponent } from "./installedModules";
import { integrationFilesBase } from "./integrationFiles";
import { hasSlotFailed, recordSlotFailure, slotKey } from "./slotFailures";

vi.mock("./importInstalledModule");

const importMock = vi.mocked(importInstalledModule);

// The cache lives for the page, so each test uses its own URL.
const URL_A = "/api/integration-files/a/aaaa/dist/web/index.mjs";
const URL_B = "/api/integration-files/b/bbbb/dist/web/index.mjs";
const URL_C = "/api/integration-files/c/cccc/dist/web/index.mjs";
const URL_D = "/api/integration-files/d/dddd/dist/web/index.mjs";
const URL_E = "/api/integration-files/e/eeee/dist/web/index.mjs";
const URL_E2 = "/api/integration-files/e/ee22/dist/web/index.mjs";

beforeEach(() => {
  importMock.mockReset();
});

describe("loadInstalledModule", () => {
  it("imports a URL once", async () => {
    importMock.mockResolvedValue({ default: { mapLayer: () => null } });
    const [a, b] = await Promise.all([loadInstalledModule(URL_A), loadInstalledModule(URL_A)]);
    expect(a).toBe(b);
    expect(importMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a bundle that reads an unshared specifier", async () => {
    importMock.mockRejectedValue(
      new TypeError("Cannot read properties of undefined (reading 'x')"),
    );
    await expect(loadInstalledModule(URL_B)).rejects.toThrow();
    await expect(loadInstalledModule(URL_B)).rejects.toThrow();
    expect(importMock).toHaveBeenCalledTimes(1);
  });

  it("imports a new URL again after a rejected one", async () => {
    importMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(loadInstalledModule(URL_E)).rejects.toThrow("offline");
    importMock.mockResolvedValueOnce({ default: { mapLayer: () => null } });
    await expect(loadInstalledModule(URL_E2)).resolves.toHaveProperty("mapLayer");
    expect(importMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a default export that is not a slot map", async () => {
    importMock.mockResolvedValue({ default: () => null });
    await expect(loadInstalledModule(URL_C)).rejects.toThrow(/not a slot map/);
  });

  it("names the URL when the default export is missing", async () => {
    importMock.mockResolvedValue({});
    await expect(loadInstalledModule(URL_D)).rejects.toThrow(
      `${URL_D}: the default export is not a slot map`,
    );
  });
});

describe("slotComponent", () => {
  it("returns only function-valued slots", () => {
    expect(slotComponent({ mapLayer: "x" } as never, "mapLayer")).toBeNull();
    expect(slotComponent({}, "mapControl")).toBeNull();
    const Layer = () => null;
    expect(slotComponent({ mapLayer: Layer }, "mapLayer")).toBe(Layer);
  });

  it("accepts components wrapped in memo, forwardRef and lazy", () => {
    const Layer = () => null;
    const memoized = memo(Layer);
    const forwarded = forwardRef<HTMLDivElement>(() => null);
    const lazyLoaded = lazy(async () => ({ default: Layer }));
    expect(slotComponent({ mapLayer: memoized }, "mapLayer")).toBe(memoized);
    expect(slotComponent({ mapControl: forwarded }, "mapControl")).toBe(forwarded);
    expect(slotComponent({ legend: lazyLoaded }, "legend")).toBe(lazyLoaded);
  });

  it("refuses a plain object", () => {
    expect(slotComponent({ mapLayer: {} } as never, "mapLayer")).toBeNull();
    expect(
      slotComponent({ mapLayer: { $$typeof: Symbol.for("react.element") } } as never, "mapLayer"),
    ).toBeNull();
  });
});

describe("integrationFilesBase", () => {
  it("builds same-origin and cross-origin bases", () => {
    expect(integrationFilesBase("", "a", "f".repeat(64))).toBe(
      `/api/integration-files/a/${"f".repeat(64)}`,
    );
    expect(integrationFilesBase("https://api.example/", "a", "f".repeat(64))).toBe(
      `https://api.example/api/integration-files/a/${"f".repeat(64)}`,
    );
    expect(integrationFilesBase("https://api.example//", "a", "f".repeat(64))).toBe(
      `https://api.example/api/integration-files/a/${"f".repeat(64)}`,
    );
  });
});

describe("slot failures", () => {
  it("keys a slot by integration, digest and slot name", () => {
    expect(slotKey("a", "d1", "panel")).toBe("a@d1:panel");
    expect(slotKey("a", undefined, "legend")).toBe("a@built-in:legend");
  });

  it("remembers a failed slot for the session", () => {
    const key = slotKey("broken", "d1", "mapLayer");
    expect(hasSlotFailed(key)).toBe(false);
    recordSlotFailure(key);
    expect(hasSlotFailed(key)).toBe(true);
    expect(hasSlotFailed(slotKey("broken", "d2", "mapLayer"))).toBe(false);
  });
});
