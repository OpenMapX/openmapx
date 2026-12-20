import { configureApiClient, configureStorage, type StorageAdapter } from "@openmapx/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@/test";

const session = vi.hoisted(() => ({ value: null as { user: { id: string } } | null }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: session.value }),
}));

import { GarageSyncBridge } from "./GarageSyncBridge";

function memoryStorage(): StorageAdapter & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getString: (k) => map.get(k) ?? null,
    setString: (k, v) => void map.set(k, v),
    remove: (k) => void map.delete(k),
  };
}

const LOCAL_VEHICLE = {
  id: "v-local",
  name: "Local Car",
  kind: "car",
  powertrain: "petrol",
  isDefault: true,
  presetId: null,
  ev: null,
  fuelConsumptionLPer100Km: 6,
  createdAt: "2026-09-01T10:00:00.000Z",
  updatedAt: "2026-09-01T10:00:00.000Z",
};

const LOCAL_PARKED = {
  id: "p-local",
  vehicleId: null,
  lat: 51.55,
  lng: 6.6,
  address: null,
  note: null,
  expiresAt: null,
  source: "manual",
  accuracyMeters: null,
  savedAt: "2026-09-01T10:00:00.000Z",
  updatedAt: "2026-09-01T10:00:00.000Z",
};

const boundary = {
  get: async (_path: string): Promise<unknown> => ({ vehicles: [] }),
  post: async (_path: string, _body: unknown): Promise<unknown> => ({
    id: "0193e4a0-0000-7000-8002-000000000003",
  }),
};

let storage: ReturnType<typeof memoryStorage>;

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function storedRows(rows: unknown[]) {
  return JSON.stringify({ version: 1, rows });
}

beforeEach(() => {
  storage = memoryStorage();
  configureStorage(storage);
  storage.map.set("openmapx:garage:vehicles", storedRows([LOCAL_VEHICLE]));
  storage.map.set("openmapx:garage:parked", storedRows([LOCAL_PARKED]));
  session.value = null;
  configureApiClient({ baseUrl: "http://garage.test", credentials: "include" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, requestOptions: unknown) => {
      const init = requestOptions as RequestInit | undefined;
      const path = new URL(String(input)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      let result: unknown;
      if (init?.method === "POST") {
        const reply = (await boundary.post(path, body)) as { id?: string };
        result = reply.id
          ? {
              name: body.name,
              kind: body.kind,
              powertrain: body.powertrain,
              isDefault: body.isDefault,
              presetId: body.presetId,
              ev: body.ev,
              fuelConsumptionLPer100Km: body.fuelConsumptionLPer100Km,
              ...reply,
            }
          : reply;
      } else {
        result = await boundary.get(path);
      }
      return new Response(JSON.stringify(result), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("GarageSyncBridge", () => {
  it.each(["vehicles", "parked"])("does not import when %s is unreadable", async (key) => {
    session.value = { user: { id: "user-1" } };
    storage.map.delete("openmapx:garage:vehicles");
    storage.map.set(`openmapx:garage:${key}`, JSON.stringify({ version: 2, rows: [] }));
    const before = new Map(storage.map);
    render(<GarageSyncBridge />, { wrapper });
    await act(async () => {});
    expect(storage.map).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does nothing while signed out", async () => {
    const post = vi.spyOn(boundary, "post");
    render(<GarageSyncBridge />, { wrapper });
    await act(async () => {});
    expect(post).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.map.get("openmapx:garage:vehicles")).toBeTruthy();
  });

  it("imports vehicles once and keeps unassigned pins local", async () => {
    session.value = { user: { id: "user-1" } };
    const post = vi
      .spyOn(boundary, "post")
      .mockResolvedValue({ id: "0193e4a0-0000-7000-8002-000000000001" } as never);
    vi.spyOn(boundary, "get").mockResolvedValue({ vehicles: [] } as never);

    const view = render(<GarageSyncBridge />, { wrapper });

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(storage.map.get("openmapx:garage:vehicles")).toBeUndefined());
    expect(storage.map.get("openmapx:garage:imported-for")).toContain("user-1");

    expect(storage.map.get("openmapx:garage:parked")).toBe(storedRows([LOCAL_PARKED]));
    for (const [url, init] of vi.mocked(fetch).mock.calls) {
      expect(url).toBe("http://garage.test/api/vehicles");
      expect(init?.body ?? "").not.toContain("51.55");
      expect(new Headers(init?.headers).get("x-openmapx-expected-user")).toBe("user-1");
    }
    view.rerender(<GarageSyncBridge />);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it("keeps local rows after a failed upload and retries on the next mount", async () => {
    session.value = { user: { id: "user-1" } };
    const post = vi
      .spyOn(boundary, "post")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ id: "0193e4a0-0000-7000-8002-000000000001" });
    vi.spyOn(boundary, "get").mockResolvedValue({ vehicles: [] });
    const view = render(<GarageSyncBridge />, { wrapper });
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(storage.map.get("openmapx:garage:vehicles")).toBeTruthy();
    expect(storage.map.get("openmapx:garage:parked")).toBeTruthy();
    expect(storage.map.get("openmapx:garage:imported-for")).toBeUndefined();
    view.unmount();
    render(<GarageSyncBridge />, { wrapper });
    await waitFor(() =>
      expect(storage.map.get("openmapx:garage:imported-for")).toContain("user-1"),
    );
    expect(post).toHaveBeenCalledTimes(2);
    expect(storage.map.get("openmapx:garage:vehicles")).toBeUndefined();
    expect(storage.map.get("openmapx:garage:parked")).toBeTruthy();
  });

  it("does not overwrite a server vehicle with the same name", async () => {
    session.value = { user: { id: "user-1" } };
    const post = vi
      .spyOn(boundary, "post")
      .mockResolvedValue({ id: "0193e4a0-0000-7000-8002-000000000006" } as never);
    vi.spyOn(boundary, "get").mockResolvedValue({
      vehicles: [
        { ...LOCAL_VEHICLE, id: "0193e4a0-0000-7000-8002-000000000001", name: "Local Car" },
      ],
    } as never);

    render(<GarageSyncBridge />, { wrapper });

    await waitFor(() => expect(storage.map.get("openmapx:garage:vehicles")).toBeUndefined());
    expect(post).not.toHaveBeenCalled();
  });
});

describe("the account's default car", () => {
  it.each([
    ["keeps the account's default", true, false],
    ["takes the local default for an account without one", false, true],
  ])("%s", async (_, accountHasDefault, importedAsDefault) => {
    session.value = { user: { id: "user-1" } };
    const post = vi
      .spyOn(boundary, "post")
      .mockResolvedValue({ id: "0193e4a0-0000-7000-8002-000000000011" } as never);
    vi.spyOn(boundary, "get").mockResolvedValue({
      vehicles: [
        {
          ...LOCAL_VEHICLE,
          id: "0193e4a0-0000-7000-8002-000000000010",
          name: "Account Car",
          isDefault: accountHasDefault,
        },
      ],
    } as never);

    render(<GarageSyncBridge />, { wrapper });

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledWith(
      "/api/vehicles",
      expect.objectContaining({ name: "Local Car", isDefault: importedAsDefault }),
    );
  });
});

describe("garage import parking ownership", () => {
  it("preserves two vehicle-specific pins under their new account IDs", async () => {
    session.value = { user: { id: "user-1" } };
    storage.map.set(
      "openmapx:garage:vehicles",
      storedRows([
        { ...LOCAL_VEHICLE, name: "Van" },
        { ...LOCAL_VEHICLE, id: "v-other", name: "van", isDefault: false },
      ]),
    );
    storage.map.set(
      "openmapx:garage:parked",
      storedRows([
        { ...LOCAL_PARKED, vehicleId: "v-local" },
        { ...LOCAL_PARKED, id: "p-other", vehicleId: "v-other", lat: 50 },
      ]),
    );
    vi.spyOn(boundary, "get").mockResolvedValue({ vehicles: [] });
    let created = 0;
    vi.spyOn(boundary, "post").mockImplementation(async () => ({
      id: `0193e4a0-0000-7000-8002-00000000010${++created}`,
    }));
    render(<GarageSyncBridge />, { wrapper });
    await waitFor(() =>
      expect(storage.map.get("openmapx:garage:imported-for")).toContain("user-1"),
    );
    expect(
      JSON.parse(storage.map.get("openmapx:garage:parked") ?? "{}").rows.map(
        (pin: { vehicleId: string }) => pin.vehicleId,
      ),
    ).toEqual(["0193e4a0-0000-7000-8002-000000000101", "0193e4a0-0000-7000-8002-000000000102"]);
  });

  it("leaves a duplicate batch intact without importing it", async () => {
    session.value = { user: { id: "user-1" } };
    storage.map.set(
      "openmapx:garage:vehicles",
      storedRows([
        { ...LOCAL_VEHICLE, name: "Van" },
        { ...LOCAL_VEHICLE, id: "v-other", name: " Van ", isDefault: false },
      ]),
    );
    const before = new Map(storage.map);
    render(<GarageSyncBridge />, { wrapper });
    await act(async () => {});
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.map).toEqual(before);
  });

  it("makes no requests when the browser only has parking", async () => {
    session.value = { user: { id: "user-1" } };
    storage.map.delete("openmapx:garage:vehicles");
    render(<GarageSyncBridge />, { wrapper });
    await act(async () => {});
    expect(fetch).not.toHaveBeenCalled();
    expect(storage.map.get("openmapx:garage:parked")).toBe(storedRows([LOCAL_PARKED]));
  });

  it("does not continue writes after an account switch during the read", async () => {
    session.value = { user: { id: "user-1" } };
    let resolveRead: (value: unknown) => void = () => {};
    vi.spyOn(boundary, "get").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
    );
    const post = vi
      .spyOn(boundary, "post")
      .mockResolvedValue({ id: "0193e4a0-0000-7000-8002-000000000003" });
    const view = render(<GarageSyncBridge />, { wrapper });
    session.value = null;
    view.rerender(<GarageSyncBridge />);
    await act(async () => resolveRead({ vehicles: [] }));
    expect(post).not.toHaveBeenCalled();
    expect(storage.map.get("openmapx:garage:vehicles")).toBeTruthy();
  });
});

it("stops sync on a malformed creation receipt without clearing local data", async () => {
  session.value = { user: { id: "user-1" } };
  vi.spyOn(boundary, "get").mockResolvedValue({ vehicles: [] });
  const post = vi.spyOn(boundary, "post").mockResolvedValue({ id: "" });
  render(<GarageSyncBridge />, { wrapper });
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(storage.map.get("openmapx:garage:vehicles")).toBeTruthy();
  expect(storage.map.get("openmapx:garage:imported-for")).toBeUndefined();
});

it("retries an empty garage marker after a refused write on mount", () => {
  storage.map.clear();
  session.value = { user: { id: "a" } };
  const write = vi.spyOn(storage, "setString").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  render(<GarageSyncBridge />, { wrapper }).unmount();
  expect(storage.map.size).toBe(0);
  render(<GarageSyncBridge />, { wrapper });
  expect(write).toHaveBeenCalledTimes(2);
  expect(fetch).not.toHaveBeenCalled();
});
