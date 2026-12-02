import { configureStorage, type StorageAdapter } from "@openmapx/core";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationSlotContext } from "@/extension-runtime/slotContext";
import { readIntegrationStorageOwners } from "@/lib/integrationStorageOwners";
import { localStorageAdapter } from "@/lib/storage";
import { integrationDatabaseName, useIntegrationStorage } from "./useIntegrationStorage";

function inSlot(integrationId: string) {
  return ({ children }: { children: ReactNode }) => (
    <IntegrationSlotContext.Provider value={{ integrationId, slot: "panel", filesBase: null }}>
      {children}
    </IntegrationSlotContext.Provider>
  );
}

beforeEach(() => {
  localStorage.clear();
  configureStorage(localStorageAdapter);
});

afterEach(() => {
  configureStorage(localStorageAdapter);
  vi.restoreAllMocks();
});

describe("useIntegrationStorage", () => {
  it("stores under the integration's own prefix", () => {
    const { result } = renderHook(() => useIntegrationStorage(), { wrapper: inSlot("acme") });
    result.current.set("grant", "v");
    expect(localStorage.getItem("openmapx:ext:acme:grant")).toBe("v");
    expect(result.current.get("grant")).toBe("v");
    result.current.remove("grant");
    expect(localStorage.getItem("openmapx:ext:acme:grant")).toBeNull();
    expect(result.current.get("grant")).toBeNull();
  });

  it("does not read another integration's values", () => {
    localStorage.setItem("openmapx:ext:other:grant", "theirs");
    const { result } = renderHook(() => useIntegrationStorage(), { wrapper: inSlot("acme") });
    expect(result.current.get("grant")).toBeNull();
  });

  it("refuses a name that could reach another key", () => {
    const { result } = renderHook(() => useIntegrationStorage(), { wrapper: inSlot("acme") });
    expect(() => result.current.set("other:grant", "v")).toThrow("Invalid storage name");
    expect(() => result.current.get("../grant")).toThrow("Invalid storage name");
    expect(() => result.current.remove("")).toThrow("Invalid storage name");
    expect(Object.keys(localStorage).filter((key) => key.startsWith("openmapx:ext:"))).toEqual([]);
  });

  it("reads nothing and writes nothing when the browser refuses storage", () => {
    const refusing: StorageAdapter = {
      getString: () => {
        throw new DOMException("denied", "SecurityError");
      },
      setString: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      remove: () => {
        throw new DOMException("denied", "SecurityError");
      },
    };
    configureStorage(refusing);
    const { result } = renderHook(() => useIntegrationStorage(), { wrapper: inSlot("acme") });
    expect(result.current.get("grant")).toBeNull();
    expect(() => result.current.set("grant", "v")).not.toThrow();
    expect(() => result.current.remove("grant")).not.toThrow();
  });

  it("works only inside an integration's slot", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderHook(() => useIntegrationStorage())).toThrow(
      "This hook works only inside an integration's slot component",
    );
  });

  it("re-exports the database name for built-ins", () => {
    expect(integrationDatabaseName("acme")).toBe("openmapx:ext:acme");
  });

  it("notes on this device which integrations use storage, so account deletion finds them", () => {
    renderHook(() => useIntegrationStorage(), { wrapper: inSlot("acme") });
    integrationDatabaseName("quakes");
    expect(() => integrationDatabaseName("../x")).toThrow("Invalid integration id");
    expect(readIntegrationStorageOwners()).toEqual(["acme", "quakes"]);
  });

  it("hands out the database name when the index cannot be written", () => {
    configureStorage({
      getString: () => null,
      setString: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      remove: () => {},
    });
    expect(integrationDatabaseName("acme")).toBe("openmapx:ext:acme");
    expect(() =>
      renderHook(() => useIntegrationStorage(), { wrapper: inSlot("acme") }),
    ).not.toThrow();
  });
});
