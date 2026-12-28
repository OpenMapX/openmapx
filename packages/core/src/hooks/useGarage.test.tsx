import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient, configureApiClient } from "../api/client";
import { configureStorage, type StorageAdapter } from "../platform/storage";
import { LOCAL_VEHICLES_KEY, type ParkedLocation } from "../vehicles";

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
  useClearParkedLocation,
  useCreateVehicle,
  useDeleteVehicle,
  useParkedLocations,
  useSaveParkedLocation,
  useUpdateParkedLocation,
  useUpdateVehicle,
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

function storedRows(rows: unknown[]) {
  return JSON.stringify({ version: 1, rows });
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

it("rejects trimmed local name collisions on create and edit but allows case differences", async () => {
  const { result } = renderHook(() => ({ create: useCreateVehicle(), edit: useUpdateVehicle() }), {
    wrapper: wrapper(client()),
  });
  const draft = { ...LOCAL_ROW, name: "Van", kind: "car", powertrain: "petrol" } as const;
  const first = await result.current.create.mutateAsync(draft);
  await expect(result.current.create.mutateAsync({ ...draft, name: " Van " })).rejects.toThrow(
    "Vehicle name taken",
  );
  const second = await result.current.create.mutateAsync({ ...draft, name: "van" });
  await expect(result.current.edit.mutateAsync({ id: second.id, name: "Van " })).rejects.toThrow(
    "Vehicle name taken",
  );
  await result.current.edit.mutateAsync({ id: first.id, name: " Van " });
  expect(fetch).not.toHaveBeenCalled();
});

describe("useVehicles", () => {
  it("reads the local store when signed out and never calls the API", async () => {
    storage.map.set(LOCAL_VEHICLES_KEY, storedRows([LOCAL_ROW]));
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
    storage.map.set(LOCAL_VEHICLES_KEY, storedRows([LOCAL_ROW]));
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

describe("useDeleteVehicle", () => {
  it.each([false, true])(
    "refreshes deleted account vehicles when parking storage is blocked (matching pin: %s)",
    async (matching) => {
      session.value = { user: { id: "a" } };
      vi.mocked(fetch).mockResolvedValueOnce(json({ ok: true }));
      const cache = client();
      const key = ["garage", "vehicles", "a"];
      cache.setQueryData(key, [LOCAL_ROW]);
      const { result } = renderHook(
        () => ({ remove: useDeleteVehicle(), save: useSaveParkedLocation() }),
        { wrapper: wrapper(cache) },
      );
      await result.current.save.mutateAsync({
        vehicleId: matching ? LOCAL_ROW.id : null,
        lat: 51.55,
        lng: 6.6,
        source: "manual",
        accuracyMeters: null,
        address: null,
        expiresAt: null,
        note: null,
      });
      const blocked = vi.spyOn(storage, "setString").mockImplementation(() => {
        throw new Error("blocked");
      });
      await expect(result.current.remove.mutateAsync(LOCAL_ROW.id)).resolves.toEqual({
        ok: true,
        parkingCleanupFailed: matching,
      });
      expect(blocked).toHaveBeenCalledTimes(matching ? 1 : 0);
      expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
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
    storage.map.set(LOCAL_VEHICLES_KEY, storedRows([LOCAL_ROW]));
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
      await waitFor(() => expect(result.current.save.status).toBe("success"));
      await waitFor(() => expect(result.current.parked.data?.[0]?.lat).toBe(DRAFT.lat));
      if (identity === "local") expect(result.current.vehicles.data?.[0]?.name).toBe("Local Car");
      expect(auth.getSession).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      unmount();
      queryClient.clear();
      onlineManager.setOnline(true);
    }
  });

  it("keeps the pin on this device across sign-out and account changes without requests", async () => {
    session.value = { user: { id: "a" } };
    const { result, rerender } = renderHook(
      () => ({
        parked: useParkedLocations(),
        save: useSaveParkedLocation(),
        edit: useUpdateParkedLocation(),
        clear: useClearParkedLocation(),
      }),
      { wrapper: wrapper(client()) },
    );
    const saved = await result.current.save.mutateAsync(DRAFT);
    assert(saved);
    await result.current.edit.mutateAsync({ id: saved.id, note: "Level 2" });
    session.value = null;
    rerender();
    await waitFor(() => expect(result.current.parked.data?.[0]?.note).toBe("Level 2"));
    session.value = { user: { id: "b" } };
    rerender();
    await result.current.clear.mutateAsync(saved.id);
    await waitFor(() => expect(result.current.parked.data).toEqual([]));
    expect(auth.getSession).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("writes to local storage when signed out", async () => {
    const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });

    await result.current.mutateAsync(DRAFT);

    const stored = JSON.parse(storage.map.get("openmapx:garage:parked") ?? "{}").rows;
    expect(stored).toHaveLength(1);
    expect(stored[0].lat).toBe(51.55);
  });

  it("leaves a vehicle's pin when two arrivals are saved for it at once", async () => {
    const { result } = renderHook(() => useSaveParkedLocation(), { wrapper: wrapper(client()) });
    const arrival = { ...DRAFT, vehicleId: "car", replacing: null };
    await Promise.all([
      result.current.mutateAsync(arrival),
      result.current.mutateAsync({ ...arrival, lat: 52 }),
    ]);
    const { rows } = JSON.parse(storage.map.get("openmapx:garage:parked") ?? "{}");
    // Newest first, but both may carry the same time.
    const saved = new Map(rows.map((pin: ParkedLocation) => [pin.vehicleId, pin.lat]));
    expect(saved).toEqual(
      new Map([
        ["car", DRAFT.lat],
        [null, 52],
      ]),
    );
  });

  it("deletes no other pin without the person's agreement to lose just that one", async () => {
    const { result } = renderHook(
      () => ({ save: useSaveParkedLocation(), edit: useUpdateParkedLocation() }),
      { wrapper: wrapper(client()) },
    );
    const save = (pin: Partial<Parameters<typeof result.current.save.mutateAsync>[0]>) =>
      result.current.save.mutateAsync({ ...DRAFT, ...pin });
    const stored = () => storage.map.get("openmapx:garage:parked") ?? "";
    const spots = () =>
      Object.fromEntries(
        JSON.parse(stored()).rows.map((pin: ParkedLocation) => [String(pin.vehicleId), pin.lat]),
      );

    const unassigned = await save({ lat: 50, replacing: null });
    const before = stored();
    expect(await save({ lat: 51, replacing: null })).toBeNull();
    expect(stored()).toBe(before);
    await save({ lat: 51, vehicleId: "car", replacing: null });
    expect(spots()).toEqual({ null: 50, car: 51 });
    // Both places are taken now, as after an arrival with several cars.
    expect(await save({ lat: 52, vehicleId: "car", replacing: null })).toBeNull();
    expect(spots()).toEqual({ null: 50, car: 51 });

    // Another tab moved the pin that the person agreed to lose.
    await result.current.edit.mutateAsync({ id: unassigned?.id ?? "", lat: 50.5 });
    expect(await save({ lat: 52, replacing: unassigned })).toBeNull();
    expect(spots()).toEqual({ null: 50.5, car: 51 });
    const { rows } = JSON.parse(stored());
    const seen = rows.find((pin: ParkedLocation) => pin.vehicleId === null);
    await save({ lat: 52, replacing: seen });
    expect(spots()).toEqual({ null: 52, car: 51 });
  });

  it("moves a pin to a vehicle in the place of the pin the person agreed to lose", async () => {
    const { result } = renderHook(
      () => ({ save: useSaveParkedLocation(), edit: useUpdateParkedLocation() }),
      { wrapper: wrapper(client()) },
    );
    const moved = await result.current.save.mutateAsync(DRAFT);
    assert(moved);
    const motorcycle = { ...DRAFT, vehicleId: "motorcycle" };
    await result.current.save.mutateAsync(motorcycle);
    await result.current.save.mutateAsync({ ...DRAFT, vehicleId: "car", lat: 53 });
    const stored = (): ParkedLocation[] =>
      JSON.parse(storage.map.get("openmapx:garage:parked") ?? "{}").rows;
    const now = () =>
      [undefined, "motorcycle"].map((v) =>
        stored().find((pin) => (v ? pin.vehicleId === v : pin.id === moved.id)),
      );
    let agreed: ParkedLocation[] | undefined;
    const answer = async () => {
      const edit = { id: moved.id, vehicleId: "motorcycle", agreed };
      const answered = await result.current.edit.mutateAsync(edit);
      if (!answered.ok) agreed = answered.asked;
      return answered;
    };

    expect(await answer()).toEqual({ ok: false, asked: now() });
    // Before each next answer, another tab saves a newer spot for the
    // motorcycle, moves that one, and edits the pin itself.
    for (const change of [
      () => result.current.save.mutateAsync({ ...motorcycle, lat: 52 }),
      () => result.current.edit.mutateAsync({ id: now()[1]?.id ?? "", lat: 52.5 }),
      () => result.current.edit.mutateAsync({ id: moved.id, note: "Level 2" }),
    ]) {
      await change();
      const before = stored();
      expect(await answer()).toEqual({ ok: false, asked: now() });
      expect(stored()).toEqual(before);
    }

    expect(await answer()).toEqual({ ok: true });
    const pins = stored().map((pin: ParkedLocation) => [pin.id, pin.vehicleId, pin.lat]);
    expect(pins).toHaveLength(2);
    expect(pins).toContainEqual([moved.id, "motorcycle", DRAFT.lat]);
    expect(pins).toContainEqual([expect.any(String), "car", 53]);
  });

  it("keeps a vehicle's pin when the pin to move there is gone", async () => {
    const { result } = renderHook(
      () => ({
        parked: useParkedLocations(),
        save: useSaveParkedLocation(),
        edit: useUpdateParkedLocation(),
      }),
      { wrapper: wrapper(client()) },
    );
    const gone = await act(() => result.current.save.mutateAsync(DRAFT));
    assert(gone);
    await waitFor(() => expect(result.current.parked.data).toHaveLength(1));
    const kept = { ...gone, id: LOCAL_ROW.id, vehicleId: "car" };
    // Another tab cleared the one pin and saved the other.
    storage.map.set("openmapx:garage:parked", storedRows([kept]));

    await act(() =>
      expect(result.current.edit.mutateAsync({ id: gone.id, vehicleId: "car" })).rejects.toThrow(),
    );

    expect(JSON.parse(storage.map.get("openmapx:garage:parked") ?? "{}").rows).toEqual([kept]);
    await waitFor(() => expect(result.current.parked.data).toEqual([kept]));
  });
});

describe("an unknown session", () => {
  it("does not read a remembered account's garage before the server names the account", async () => {
    storage.map.set("openmapx:garage:owner", "user-1");
    session.isPending = true;
    const { result } = renderHook(() => useVehicles(), { wrapper: wrapper(client()) });
    expect(result.current.fetchStatus).toBe("idle");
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
  it("refuses an invalid parking expiry and keeps the record", async () => {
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
    storage.map.set("openmapx:garage:parked", storedRows([record]));
    const { result } = renderHook(() => useUpdateParkedLocation(), { wrapper: wrapper(client()) });
    const tooFar = new Date(Date.now() + 40 * 86_400_000).toISOString();
    await expect(result.current.mutateAsync({ id: record.id, expiresAt: tooFar })).rejects.toThrow(
      /expiry/,
    );
    const stored = JSON.parse(storage.map.get("openmapx:garage:parked") ?? "{}").rows;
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
