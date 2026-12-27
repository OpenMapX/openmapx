import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  save: vi.fn(async () => ({ id: "p1" })),
  local: [] as { id: string; kind: string; isDefault: boolean }[],
  vehicles: [] as { id: string; kind: string; isDefault: boolean }[] | undefined,
  fix: { status: "ok", fix: { lat: 51.55, lng: 6.6, accuracy: 8 } } as unknown,
  reverse: vi.fn(async () => ({ address: "Unter den Linden 37" }) as { address: string } | null),
}));

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSaveParkedLocation: () => ({ mutateAsync: state.save, isPending: false }),
  useVehicles: () => ({ data: state.vehicles }),
  useGarageIdentity: () => (state.local.length ? "local" : "account"),
  readLocalVehicles: () => state.local,
  apiClient: { get: state.reverse },
}));

vi.mock("@/lib/mobile/useForegroundLocation", () => ({
  useForegroundLocation: () => async () => state.fix,
}));

import { useSaveParking } from "./useSaveParking";

const CAR = { id: "car", kind: "car", isDefault: true };
const MOTORCYCLE = { id: "motorcycle", kind: "motorcycle", isDefault: false };

beforeEach(() => {
  state.save.mockClear();
  state.reverse.mockClear();
  state.vehicles = [];
  state.local = [];
  state.fix = { status: "ok", fix: { lat: 51.55, lng: 6.6, accuracy: 8 } };
});

describe("useSaveParking", () => {
  it("saves an explicit coordinate as a manual save", async () => {
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveAt([6.6, 51.55], { address: "Am Kuhteich 42" })).resolves.toBe(
      "saved",
    );
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({
        lat: 51.55,
        lng: 6.6,
        address: "Am Kuhteich 42",
        source: "manual",
        accuracyMeters: null,
      }),
    );
  });

  it("takes a fresh fix for saveHere and records its accuracy", async () => {
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveHere()).resolves.toBe("saved");
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({ source: "device", accuracyMeters: 8 }),
    );
  });

  it("assigns the only vehicle", async () => {
    state.vehicles = [CAR];
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveAt([6.6, 51.55], {});
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ vehicleId: "car" }));
    // Its new spot replaces the previous one.
    expect(state.save).toHaveBeenCalledWith(expect.not.objectContaining({ replacing: null }));
  });

  it("assigns a vehicle of the kind that was driven", async () => {
    state.vehicles = [CAR, MOTORCYCLE];
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveHere({ source: "arrival", mode: "motorcycle" });
    expect(state.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ vehicleId: "motorcycle" }),
    );
    await result.current.saveHere({ source: "arrival", mode: "driving" });
    expect(state.save).toHaveBeenLastCalledWith(expect.objectContaining({ vehicleId: "car" }));
  });

  it("names no vehicle for a pin saved by hand with several vehicles", async () => {
    state.vehicles = [CAR, MOTORCYCLE];
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveAt([6.6, 51.55], {});
    expect(state.save).toHaveBeenLastCalledWith(expect.objectContaining({ vehicleId: null }));
    await result.current.saveHere();
    expect(state.save).toHaveBeenLastCalledWith(expect.objectContaining({ vehicleId: null }));
  });

  it("gives an arrival to the default of several cars only while it has no pin", async () => {
    state.vehicles = [{ ...CAR, id: "second", isDefault: false }, CAR];
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveHere({ source: "arrival", mode: "driving" });
    expect(state.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ vehicleId: "car", replacing: null }),
    );
  });

  it("reads this device's garage at the moment of saving, which another tab may have changed", async () => {
    state.vehicles = [CAR];
    state.local = [CAR, { ...CAR, id: "second", isDefault: false }];
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveAt([6.6, 51.55], {});
    expect(state.save).toHaveBeenLastCalledWith(expect.objectContaining({ vehicleId: null }));
    await result.current.saveHere({ source: "arrival", mode: "driving" });
    expect(state.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ vehicleId: "car", replacing: null }),
    );
  });

  it("names no vehicle if sign-in moved the local garage while waiting for the fix", async () => {
    state.vehicles = [{ ...CAR, id: "local-car" }];
    state.local = state.vehicles;
    const fix = Promise.withResolvers<unknown>();
    state.fix = fix.promise;
    const { result, rerender } = renderHook(() => useSaveParking());
    const saving = result.current.saveHere();
    state.local = [];
    state.vehicles = [{ ...CAR, id: "imported-car" }];
    rerender();
    fix.resolve({ status: "ok", fix: { lat: 51.55, lng: 6.6, accuracy: 8 } });
    await expect(saving).resolves.toBe("saved");
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ vehicleId: null }));
  });

  it("deletes no pin while the account's vehicles are not known", async () => {
    state.vehicles = undefined;
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveAt([6.6, 51.55], {});
    expect(state.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ vehicleId: null, replacing: null }),
    );
  });

  it("reports an unavailable fix without calling the mutation", async () => {
    state.fix = { status: "denied" };
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveHere()).resolves.toBe("unavailable");
    expect(state.save).not.toHaveBeenCalled();
  });

  it("reports a failed write", async () => {
    state.save.mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveAt([6.6, 51.55], {})).resolves.toBe("failed");
  });

  it("allows an arrival save to be labelled as such", async () => {
    const { result } = renderHook(() => useSaveParking());
    await result.current.saveHere({ source: "arrival" });
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ source: "arrival" }));
  });

  it("does not send a parking fix to the geocoder", async () => {
    const { result } = renderHook(() => useSaveParking());
    await expect(result.current.saveHere()).resolves.toBe("saved");
    expect(state.reverse).not.toHaveBeenCalled();
    expect(state.save).toHaveBeenCalledWith(expect.objectContaining({ address: null }));
  });
});
