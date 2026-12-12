import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient, configureApiClient } from "../api/client";
import { configureStorage, type StorageAdapter } from "../platform/storage";
import { LOCAL_VEHICLES_KEY } from "../vehicles";

const session = vi.hoisted(() => ({
  value: null as { user: { id: string } } | null,
  isPending: false,
  error: null as unknown,
}));
vi.mock("../auth/useSession", () => ({
  useSession: () => ({ data: session.value, isPending: session.isPending, error: session.error }),
}));
const auth = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("../auth/client", () => ({ authClient: { getSession: auth.getSession } }));

import {
  useDefaultVehicle,
  useParkedLocations,
  useSaveParkedLocation,
  useUpdateParkedLocation,
  useVehicles,
} from "./useGarage";

function memoryStorage(): StorageAdapter & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getString: (k) => map.get(k) ?? null,
    setString: (k, v) => void map.set(k, v),
    remove: (k) => void map.delete(k),
  };
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

let storage: ReturnType<typeof memoryStorage>;

const LOCAL_ROW = {
  id: "0193e4a0-0000-7000-8002-000000000008",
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

function json(value: unknown) {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

beforeEach(() => {
  storage = memoryStorage();
  configureStorage(storage);
  session.value = null;
  session.isPending = false;
  session.error = null;
  auth.getSession.mockReset();
  auth.getSession.mockResolvedValue({ data: null, error: new TypeError("Failed to fetch") });
  configureApiClient({ baseUrl: "http://garage.test", credentials: "include" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, _init?: unknown) => json({ vehicles: [] })),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useVehicles", () => {
  it("reads the local store when signed out and never calls the API", async () => {
    storage.map.set(LOCAL_VEHICLES_KEY, JSON.stringify([LOCAL_ROW]));
    const get = vi.spyOn(apiClient, "get");

    const { result } = renderHook(() => useVehicles(), { wrapper: wrapper(client()) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.[0]?.name).toBe("Local Car");
    expect(get).not.toHaveBeenCalled();
  });

  it("reads the API when signed in", async () => {
    session.value = { user: { id: "user-1" } };
    const serverRow = {
      ...LOCAL_ROW,
      id: "0193e4a0-0000-7000-8002-000000000001",
      name: "Server Car",
    };
    const get = vi.mocked(fetch).mockImplementation(async () => json({ vehicles: [serverRow] }));

    const { result } = renderHook(() => useVehicles(), { wrapper: wrapper(client()) });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.[0]?.name).toBe("Server Car");
    expect(get).toHaveBeenCalledWith(
      "http://garage.test/api/vehicles",
      expect.objectContaining({ method: "GET", credentials: "include" }),
    );
  });

  it("caches the two identities separately", async () => {
    storage.map.set(LOCAL_VEHICLES_KEY, JSON.stringify([LOCAL_ROW]));
    vi.mocked(fetch).mockImplementation(async () =>
      json({
        vehicles: [
          { ...LOCAL_ROW, id: "0193e4a0-0000-7000-8002-000000000001", name: "Server Car" },
        ],
      }),
    );
    const shared = client();

    const anonymous = renderHook(() => useVehicles(), { wrapper: wrapper(shared) });
    await waitFor(() => expect(anonymous.result.current.data?.[0]?.name).toBe("Local Car"));

    session.value = { user: { id: "user-1" } };
    const signedIn = renderHook(() => useVehicles(), { wrapper: wrapper(shared) });
    await waitFor(() => expect(signedIn.result.current.data?.[0]?.name).toBe("Server Car"));
  });
});

describe("useDefaultVehicle", () => {
  it("returns the default, or the only vehicle when none is flagged", async () => {
    storage.map.set(
      LOCAL_VEHICLES_KEY,
      JSON.stringify([{ ...LOCAL_ROW, isDefault: false, name: "Only" }]),
    );
    const { result } = renderHook(() => useDefaultVehicle(), { wrapper: wrapper(client()) });
    await waitFor(() => expect(result.current?.name).toBe("Only"));
  });

  it("returns null with an empty garage", async () => {
    const { result } = renderHook(
      () => ({ vehicles: useVehicles(), selected: useDefaultVehicle() }),
      { wrapper: wrapper(client()) },
    );
    await waitFor(() => expect(result.current.vehicles.isSuccess).toBe(true));
    expect(result.current.selected).toBeNull();
  });
});

describe("useSaveParkedLocation", () => {
  const DRAFT = {
    vehicleId: null,
    lat: 51.55,
    lng: 6.6,
    address: null,
    note: null,
    expiresAt: null,
    source: "manual" as const,
    accuracyMeters: null,
  };

  it.each(["local", "account", "unknown"])("settles %s parking while offline", async (identity) => {
    storage.map.set(LOCAL_VEHICLES_KEY, JSON.stringify([LOCAL_ROW]));
    if (identity === "account") session.value = { user: { id: "a" } };
    if (identity === "unknown") session.isPending = true;
    onlineManager.setOnline(false);
    const queryClient = client();
    const { result, unmount } = renderHook(
      () => ({
        vehicles: useVehicles(),
        parked: useParkedLocations(),
        save: useSaveParkedLocation(),
      }),
      { wrapper: wrapper(queryClient) },
    );
    try {
      act(() => result.current.save.mutate(DRAFT));
      await waitFor(() =>
        expect(result.current.save.status).toBe(identity === "local" ? "success" : "error"),
      );
      if (identity === "local") {
        await waitFor(() => expect(result.current.parked.data?.[0]?.lat).toBe(DRAFT.lat));
        expect(result.current.vehicles.data?.[0]?.name).toBe("Local Car");
      } else expect(storage.map.get("openmapx:garage:parked")).toBeUndefined();
      expect(auth.getSession).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      unmount();
      queryClient.clear();
      onlineManager.setOnline(true);
    }
  });

  it("writes to local storage when signed out", async () => {
    const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });

    await result.current.mutateAsync(DRAFT);

    const stored = JSON.parse(storage.map.get("openmapx:garage:parked") ?? "[]");
    expect(stored).toHaveLength(1);
    expect(stored[0].lat).toBe(51.55);
  });

  it("PUTs to the API when signed in", async () => {
    session.value = { user: { id: "user-1" } };
    const put = vi.mocked(fetch).mockImplementation(async () =>
      json({
        ...DRAFT,
        id: "0193e4a0-0000-7000-8002-000000000002",
        savedAt: LOCAL_ROW.createdAt,
        updatedAt: LOCAL_ROW.updatedAt,
      }),
    );

    const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });
    await result.current.mutateAsync(DRAFT);

    expect(put).toHaveBeenCalledWith(
      "http://garage.test/api/parking",
      expect.objectContaining({ method: "PUT", body: JSON.stringify(DRAFT) }),
    );
    expect(storage.map.get("openmapx:garage:parked")).toBeUndefined();
  });
});

describe("an unknown session", () => {
  const DRAFT = {
    vehicleId: null,
    lat: 51.55,
    lng: 6.6,
    address: null,
    note: null,
    expiresAt: null,
    source: "manual" as const,
    accuracyMeters: null,
  };

  it("asks the server whose parking it is while the session loads", async () => {
    storage.map.set("openmapx:garage:owner", "user-1");
    session.isPending = true;
    auth.getSession.mockResolvedValue({ data: { user: { id: "user-1" } }, error: null });
    const put = vi.mocked(fetch).mockImplementation(async () =>
      json({
        ...DRAFT,
        id: "0193e4a0-0000-7000-8002-000000000002",
        savedAt: LOCAL_ROW.createdAt,
        updatedAt: LOCAL_ROW.updatedAt,
      }),
    );
    const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });
    await result.current.mutateAsync(DRAFT);
    expect(new Headers(put.mock.calls[0]?.[1]?.headers).get("x-openmapx-expected-user")).toBe(
      "user-1",
    );
    expect(put).toHaveBeenCalledWith(
      "http://garage.test/api/parking",
      expect.objectContaining({ method: "PUT" }),
    );
    expect(storage.map.get("openmapx:garage:parked")).toBeUndefined();
  });

  it("does not read a remembered account's garage before the server names the account", async () => {
    storage.map.set("openmapx:garage:owner", "user-1");
    session.isPending = true;
    const { result } = renderHook(() => useVehicles(), { wrapper: wrapper(client()) });
    expect(result.current.fetchStatus).toBe("idle");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("writes nothing locally for a remembered account whose session cannot be confirmed", async () => {
    storage.map.set("openmapx:garage:owner", "user-1");
    session.error = new TypeError("Failed to fetch");
    const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });
    await expect(result.current.mutateAsync(DRAFT)).rejects.toThrow(/session/);
    expect(storage.map.get("openmapx:garage:parked")).toBeUndefined();
  });

  it("keeps a signed-out garage local while the session cannot be read", async () => {
    storage.map.set("openmapx:garage:owner", "local");
    session.error = new TypeError("Failed to fetch");
    const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });
    await result.current.mutateAsync(DRAFT);
    expect(JSON.parse(storage.map.get("openmapx:garage:parked") ?? "[]")).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it("refuses a write, and reads nothing, before any owner is known", async () => {
    session.isPending = true;
    const { result } = renderHook(
      () => ({ save: useSaveParkedLocation(), vehicles: useVehicles() }),
      { wrapper: wrapper(client()) },
    );
    await expect(result.current.save.mutateAsync(DRAFT)).rejects.toThrow(/session/);
    expect(result.current.vehicles.fetchStatus).toBe("idle");
    expect(storage.map.get("openmapx:garage:parked")).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("remembers the owner the server named", async () => {
    session.value = { user: { id: "user-9" } };
    renderHook(() => useVehicles(), { wrapper: wrapper(client()) });
    await waitFor(() => expect(storage.map.get("openmapx:garage:owner")).toBe("user-9"));
    session.value = null;
    renderHook(() => useVehicles(), { wrapper: wrapper(client()) });
    await waitFor(() => expect(storage.map.get("openmapx:garage:owner")).toBe("local"));
  });
});

describe("local validation", () => {
  it("refuses a local parking change the server would refuse and keeps the record", async () => {
    const record = {
      id: "0193e4a0-0000-7000-8002-000000000003",
      vehicleId: null,
      lat: 51.55,
      lng: 6.6,
      address: null,
      note: null,
      expiresAt: null,
      source: "manual",
      accuracyMeters: null,
      savedAt: LOCAL_ROW.createdAt,
      updatedAt: LOCAL_ROW.updatedAt,
    };
    storage.map.set("openmapx:garage:parked", JSON.stringify([record]));
    const { result } = renderHook(() => useUpdateParkedLocation(), { wrapper: wrapper(client()) });
    const tooFar = new Date(Date.now() + 40 * 86_400_000).toISOString();
    await expect(result.current.mutateAsync({ id: record.id, expiresAt: tooFar })).rejects.toThrow(
      /expiry/,
    );
    const stored = JSON.parse(storage.map.get("openmapx:garage:parked") ?? "[]");
    expect(stored).toHaveLength(1);
    expect(stored[0].expiresAt).toBeNull();
  });
});

it("rejects a malformed remote vehicle instead of publishing it into the account cache", async () => {
  session.value = { user: { id: "user-1" } };
  vi.mocked(fetch).mockImplementation(async () =>
    json({ vehicles: [{ ...LOCAL_ROW, kind: "hovercraft" }] }),
  );
  const { result } = renderHook(() => useVehicles(), { wrapper: wrapper(client()) });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.data).toBeUndefined();
});

it("refuses a vehicle response whose confidentiality metadata is missing", async () => {
  session.value = { user: { id: "user-1" } };
  vi.mocked(fetch).mockImplementation(
    async () =>
      new Response(JSON.stringify({ vehicles: [LOCAL_ROW] }), {
        headers: { "content-type": "application/json" },
      }),
  );
  const { result } = renderHook(() => useVehicles(), { wrapper: wrapper(client()) });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(result.current.data).toBeUndefined();
});

it("cancels the prior account acquisition when the identity changes", async () => {
  session.value = { user: { id: "user-1" } };
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  vi.mocked(fetch)
    .mockImplementationOnce(async () => pending)
    .mockImplementation(async () =>
      json({ vehicles: [{ ...LOCAL_ROW, id: "0193e4a0-0000-7000-8002-000000000009" }] }),
    );
  const shared = client();
  const view = renderHook(() => useVehicles(), { wrapper: wrapper(shared) });
  try {
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const options = vi.mocked(fetch).mock.calls[0]?.[1];
    assert.isDefined(options, "the account read was sent without options");
    session.value = { user: { id: "user-2" } };
    view.rerender();
    await waitFor(() =>
      expect(view.result.current.data?.[0]?.id).toBe("0193e4a0-0000-7000-8002-000000000009"),
    );
    expect(options.signal?.aborted).toBe(true);
    release(json({ vehicles: [{ ...LOCAL_ROW, id: "0193e4a0-0000-7000-8002-00000000000a" }] }));
    await waitFor(() =>
      expect(shared.getQueryData(["garage", "vehicles", "user-1"])).toBeUndefined(),
    );
    expect(view.result.current.data?.[0]?.id).toBe("0193e4a0-0000-7000-8002-000000000009");
  } finally {
    release(json({ vehicles: [] }));
    view.unmount();
    shared.clear();
  }
});

it("survives a blocked owner hint but reports a refused durable save", async () => {
  storage.setString = () => {
    throw new Error("blocked");
  };
  const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });
  await expect(
    result.current.mutateAsync({
      vehicleId: null,
      lat: 51,
      lng: 6,
      address: null,
      note: null,
      expiresAt: null,
      source: "manual",
      accuracyMeters: null,
    }),
  ).rejects.toThrow("blocked");
});
